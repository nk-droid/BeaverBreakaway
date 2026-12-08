import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { ApiError, ProfileDeleteResponse } from '../../src/shared/contracts/api.ts';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import {
  LIVE_RULES,
  LiveKeys,
  type LiveInputAck,
  type LiveJoinResponse,
  type LiveMatchSnapshot,
  type LiveRealtimeMessage,
  type LiveResultResponse,
} from '../../src/shared/contracts/live.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { runWatchdog } from '../../src/server/jobs/watchdog.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import type { LiveScorer } from '../../src/server/services/live-engine.ts';
import { forgetLivePlayer } from '../../src/server/services/live.ts';
import { checkRankingInvariants, liveSourceId, recordLiveScore } from '../../src/server/services/ranking.ts';
import { LIVE_TOMBSTONE_NAME, readMatch } from '../../src/server/storage/live.ts';
import { TODAY, call, world, type World } from './ranking-support.ts';

/** Scores one log per build press, as a deterministic stand-in engine. */
const stubEngine: LiveScorer = {
  replayLiveMatch(manifest, frames) {
    const scores = frames.map((slot) => slot.filter((s) => s?.build === true).length);
    return {
      ok: true,
      summaries: scores.map((score, slot) => ({
        slot,
        score,
        bestHaul: Math.min(score, 12),
        deposits: score > 0 ? 1 : 0,
        bridgesBuilt: 0,
        bumps: 0,
        logsLost: 0,
        firstDepositTick: score > 0 ? 1799 : null,
      })),
      finalStateHash: canonicalHash(scores),
      state: { rulesVersion: 'bb-live-1', contentHash: manifest.contentHash, tick: 1800, finished: true, beavers: [], worldLogs: [], spent: [], bridges: {}, bridgeBuilders: {} },
    };
  },
};

const ALICE = 't2_alice';
const ALICE_NAME = 'name_t2_alice';
const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

const contextFor = (w: World, userId: string) => () => ({
  ...w.p.context(),
  postId: w.today.postId,
  postData: w.today.postData,
  userId,
  username: `name_${userId}`,
});
const liveAs = (w: World, userId: string): Hono => createLiveRoutes({ ...w.p, context: contextFor(w, userId) }, stubEngine);
const appAs = (w: World, userId: string): Hono => createApp({ ...w.p, context: contextFor(w, userId) });

const deleteData = (w: World, userId: string) =>
  call<ProfileDeleteResponse & ApiError>(appAs(w, userId), 'POST', '/api/profile/delete', { confirm: 'DELETE' });

/** Every key and value in Redis, and every broadcast since `sentFrom`, must be free of the player's ID and name. */
const assertForgotten = async (w: World, sentFrom = 0): Promise<void> => {
  for (const key of w.p.redis.controls.keys()) {
    assert.ok(!key.includes(ALICE), `key ${key} names the player`);
    const values = await Promise.all([
      w.p.redis.get(key).catch(() => undefined),
      w.p.redis.hGetAll(key).catch(() => undefined),
      w.p.redis.zRange(key, 0, -1).catch(() => undefined),
    ]);
    const text = JSON.stringify(values);
    assert.ok(!text.includes(ALICE) && !text.includes(ALICE_NAME), `${key} still holds the player's identity: ${text.slice(0, 200)}`);
  }
  const sent = JSON.stringify(w.p.realtime.sent.slice(sentFrom));
  assert.ok(!sent.includes(ALICE) && !sent.includes(ALICE_NAME), 'no later broadcast names the player');
};

/** Alice and Bob join the next round, in that order. */
const twoSeats = async (w: World) => {
  const alice = liveAs(w, ALICE);
  const bob = liveAs(w, 't2_bob');
  const joined = await call<LiveJoinResponse>(alice, 'POST', '/api/live/join', {});
  assert.equal((await call<LiveJoinResponse>(bob, 'POST', '/api/live/join', {})).body.slot, 1);
  return { alice, bob, matchId: joined.body.matchId, start: ms(joined.body.startAt) };
};

const send = (app: Hono, matchId: string, from: number, builds: number[]) =>
  call<LiveInputAck & ApiError>(app, 'POST', '/api/live/inputs', { matchId, from, directions: Array<number>(10).fill(64), builds });

describe('delete my data reaches live play', () => {
  it('frees the seat in the lobby and compacts the roster', async () => {
    const w = await world();
    const { bob, matchId } = await twoSeats(w);
    const sentFrom = w.p.realtime.sent.length;
    const res = await deleteData(w, ALICE);
    assert.deepEqual([res.status, res.body], [200, { deleted: true, pendingCleanup: false }]);
    const match = await readMatch(w.p, matchId);
    assert.deepEqual(match?.slots.map((s) => [s.userId, s.displayName]), [['t2_bob', 'name_t2_bob']]);
    assert.equal((await call<LiveJoinResponse>(bob, 'POST', '/api/live/join', {})).body.slot, 0, 'Bob moved to slot 0');
    const roster = w.p.realtime.sent.slice(sentFrom).map((m) => m.message as LiveRealtimeMessage);
    assert.deepEqual(roster, [{ t: 'roster', players: [{ slot: 0, displayName: 'name_t2_bob' }] }]);
    await assertForgotten(w, sentFrom);
  });

  it('keeps a running seat and its inputs but tombstones its identity, and never ranks it', async () => {
    const w = await world();
    const { alice, bob, matchId, start } = await twoSeats(w);
    w.p.clock.set(start);
    assert.deepEqual((await send(alice, matchId, 0, [0, 1, 2, 3])).body.accepted.length, 10);
    await send(bob, matchId, 0, [0, 1]);
    w.p.clock.set(start + 5_000);
    const sentFrom = w.p.realtime.sent.length;
    assert.equal((await deleteData(w, ALICE)).status, 200);

    const late = await send(alice, matchId, 40, [40]);
    assert.deepEqual([late.status, late.body.code], [403, 'RUN_OWNER_MISMATCH'], 'the deleted player no longer holds the seat');
    const snap = await call<LiveMatchSnapshot>(bob, 'GET', `/api/live/match/${matchId}`);
    assert.deepEqual(snap.body.players.map((p) => p.displayName), [LIVE_TOMBSTONE_NAME, 'name_t2_bob']);
    assert.equal(snap.body.inputs[0]?.directions.length, 10, 'the seat keeps replaying its stored inputs');

    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
    const result = await call<LiveResultResponse>(bob, 'POST', '/api/live/result', { matchId });
    assert.deepEqual(
      result.body.standings.map((s) => [s.slot, s.displayName, s.score, s.place]),
      [
        [0, LIVE_TOMBSTONE_NAME, 4, 1],
        [1, 'name_t2_bob', 2, 2],
      ]
    );
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_bob'), 2);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 1, 'the tombstoned seat is not ranked');
    await runWatchdog(w.p, stubEngine);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 1, 'nor by the sweep');
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    await assertForgotten(w, sentFrom);
  });

  it('anonymizes a finished match and removes the player’s ranked live score', async () => {
    const w = await world();
    const { alice, bob, matchId, start } = await twoSeats(w);
    w.p.clock.set(start);
    await send(alice, matchId, 0, [0, 1, 2]);
    await send(bob, matchId, 0, [0, 1, 2, 3, 4]);
    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
    const before = await call<LiveResultResponse>(alice, 'POST', '/api/live/result', { matchId });
    assert.deepEqual(before.body.standings.map((s) => s.displayName), ['name_t2_bob', ALICE_NAME]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), ALICE), 3);
    assert.ok(!(await w.p.redis.get(LiveKeys.result(matchId)))!.includes(ALICE_NAME), 'stored results never hold names');

    const sentFrom = w.p.realtime.sent.length;
    assert.equal((await deleteData(w, ALICE)).status, 200);
    const after = await call<LiveResultResponse>(bob, 'POST', '/api/live/result', { matchId });
    assert.deepEqual(
      after.body.standings.map((s) => [s.displayName, s.score, s.place]),
      [
        ['name_t2_bob', 5, 1],
        [LIVE_TOMBSTONE_NAME, 3, 2],
      ],
      "other players' standings are unchanged apart from the name"
    );
    assert.deepEqual([after.body.finalStateHash, after.body.me?.score], [before.body.finalStateHash, 5]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), ALICE), undefined);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '3': '0', '5': '1' });
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    assert.equal(w.p.realtime.sent.length, sentFrom, 'a finished match needs no roster broadcast');
    await assertForgotten(w, sentFrom);
  });

  it('skips a score record that a deletion overtakes mid-transaction', async () => {
    const w = await world();
    const { matchId, start } = await twoSeats(w);
    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
    const watch = w.p.redis.watch;
    let raced = false;
    w.p.redis.watch = async (...keys) => {
      const tx = await watch(...keys);
      if (!raced && keys.includes(LiveKeys.match(matchId)) && keys.includes(Keys.best(TODAY, ALICE))) {
        raced = true;
        w.p.redis.watch = watch;
        await forgetLivePlayer(w.p, ALICE);
      }
      return tx;
    };
    const outcome = await recordLiveScore(w.p, {
      day: TODAY,
      userId: ALICE,
      sourceId: liveSourceId(matchId, 0),
      score: 9,
      bestHaul: 9,
      bridgesBuilt: 0,
      challengeId: w.today.manifest.challengeId,
      seat: { matchId, slot: 0 },
    });
    assert.equal(raced, true);
    assert.deepEqual(outcome.status === 'aborted' && outcome.value, { kind: 'skipped', reason: 'deleted' });
    assert.equal(await w.p.redis.get(Keys.best(TODAY, ALICE)), undefined);
  });

  it('removes the pointer, seat index and rate counters, and repeats cleanly', async () => {
    const w = await world();
    const { alice, matchId } = await twoSeats(w);
    await call(appAs(w, ALICE), 'POST', '/api/runs/start', {});
    assert.ok(await w.p.redis.get(LiveKeys.current(ALICE)));
    assert.equal(await w.p.redis.zScore(LiveKeys.userMatches(ALICE), matchId) !== undefined, true);
    assert.equal(w.p.redis.controls.keys('bb:v1:rate:').filter((k) => k.includes(ALICE)).length, 2, 'join and start counters');
    const sentFrom = w.p.realtime.sent.length;
    assert.equal((await deleteData(w, ALICE)).status, 200);
    await assertForgotten(w, sentFrom);
    const keys = w.p.redis.controls.keys();
    assert.deepEqual((await deleteData(w, ALICE)).body, { deleted: true, pendingCleanup: false });
    assert.deepEqual(w.p.redis.controls.keys(), keys, 'a repeat changes nothing');
    assert.equal((await call<LiveJoinResponse>(alice, 'POST', '/api/live/join', {})).status, 200, 'the player can play again');
  });
});
