import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { ApiError, BootstrapResponse, LeaderboardResponse } from '../../src/shared/contracts/api.ts';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import {
  LIVE_RETENTION_MS,
  LIVE_RULES,
  LiveKeys,
  liveChannel,
  nextRoundStart,
  sampleDeadline,
  sampleFinalAt,
  type LiveInputAck,
  type LiveJoinResponse,
  type LiveLeaveResponse,
  type LiveMatchSnapshot,
  type LiveRealtimeMessage,
  type LiveResultResponse,
} from '../../src/shared/contracts/live.ts';
import { Keys, RATE_LIMITS } from '../../src/shared/contracts/storage.ts';
import { dayWindow, isoOf, parseIso } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import type { LiveScorer } from '../../src/server/services/live-engine.ts';
import { settleFinishedRounds } from '../../src/server/services/live.ts';
import { checkRankingInvariants, excludePlayer } from '../../src/server/services/ranking.ts';
import { NOON, TODAY, YESTERDAY, call, seedDay, world, type Seeded, type World } from './ranking-support.ts';

// ------------------------------------------------------------ support

/**
 * A deterministic stand-in for the shared live engine until it merges:
 * each slot scores one log per build press it sent, so tests choose scores
 * through real stored inputs. Missing samples score nothing.
 */
const stubEngine: LiveScorer & { calls: number } = {
  calls: 0,
  replayLiveMatch(manifest, frames) {
    stubEngine.calls += 1;
    const scores = frames.map((slot) => Math.min(manifest.logs.length, slot.filter((s) => s?.build === true).length));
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

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

/** A live router for one user on a post (each concurrent request carries its own identity). */
const liveAs = (w: World, userId: string | undefined, post: Seeded = w.today, engine: LiveScorer = stubEngine): Hono =>
  createLiveRoutes(
    { ...w.p, context: () => ({ ...w.p.context(), postId: post.postId, postData: post.postData, userId, username: userId ? `name_${userId}` : undefined }) },
    engine
  );

const join = (app: Hono) => call<LiveJoinResponse & ApiError>(app, 'POST', '/api/live/join', {});
const leave = (app: Hono, matchId: string) => call<LiveLeaveResponse & ApiError>(app, 'POST', '/api/live/leave', { matchId });
const send = (app: Hono, matchId: string, from: number, directions: number[], builds: number[] = []) =>
  call<LiveInputAck & ApiError>(app, 'POST', '/api/live/inputs', { matchId, from, directions, builds });
const result = (app: Hono, matchId: string) => call<LiveResultResponse & ApiError>(app, 'POST', '/api/live/result', { matchId });
const snapshot = (app: Hono, matchId: string, since?: number) =>
  call<LiveMatchSnapshot & ApiError>(app, 'GET', `/api/live/match/${matchId}${since === undefined ? '' : `?since=${since}`}`);

const messages = (w: World, matchId: string): LiveRealtimeMessage[] =>
  w.p.realtime.sent.filter((m) => m.channel === liveChannel(matchId)).map((m) => m.message as LiveRealtimeMessage);

/** Each user presses build on `presses` samples (one batch per 10 samples, at the batch's own deadline time). */
const play = async (w: World, apps: Map<string, Hono>, matchId: string, presses: Record<string, number>, start: number) => {
  for (let from = 0; from < 600; from += 10) {
    w.p.clock.set(start + from * 100);
    for (const [userId, count] of Object.entries(presses)) {
      const builds = Array.from({ length: 10 }, (_, i) => from + i).filter((sample) => sample < count);
      const ack = await send(apps.get(userId)!, matchId, from, Array<number>(10).fill(64), builds);
      assert.equal(ack.status, 200, JSON.stringify(ack.body));
    }
  }
};

const users = (n: number, prefix = 'p'): string[] => Array.from({ length: n }, (_, i) => `t2_${prefix}${i}`);

// ------------------------------------------------------------ join and leave

describe('POST /api/live/join', () => {
  it('puts 10 concurrent joiners into rooms of 8 and 2, each exactly once', async () => {
    const w = await world();
    const ids = users(10);
    const replies = await Promise.all(ids.map((id) => join(liveAs(w, id))));
    assert.ok(replies.every((r) => r.status === 200), JSON.stringify(replies.find((r) => r.status !== 200)?.body));
    const start = nextRoundStart(NOON);
    const byMatch = new Map<string, number[]>();
    for (const r of replies) byMatch.set(r.body.matchId, [...(byMatch.get(r.body.matchId) ?? []), r.body.slot]);
    assert.deepEqual([...byMatch.keys()].sort(), [`${start}-0`, `${start}-1`]);
    assert.deepEqual(byMatch.get(`${start}-0`)?.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(byMatch.get(`${start}-1`)?.sort((a, b) => a - b), [0, 1]);
    for (const id of ids) assert.ok(await w.p.redis.get(LiveKeys.current(id)));
    const first = replies[0]!.body;
    assert.deepEqual(
      [first.joinClosesAt, first.startAt, first.finishAt, first.resultAt, first.rulesVersion, first.contentHash],
      [isoOf(start - 3_000), isoOf(start), isoOf(start + 60_000), isoOf(start + 60_000 + LIVE_RULES.resultDelayMs), 'bb-live-1', w.today.manifest.contentHash]
    );
    assert.equal(first.channel, liveChannel(first.matchId));
    assert.match(first.channel, /^[A-Za-z0-9_]+$/);
  });

  it('returns the same match to a rejoining player, through the end of the round', async () => {
    const w = await world();
    const app = liveAs(w, 't2_a');
    const first = await join(app);
    const again = await join(app);
    assert.deepEqual([again.body.matchId, again.body.slot], [first.body.matchId, first.body.slot]);
    w.p.clock.set(ms(first.body.startAt) + 30_000);
    assert.equal((await join(app)).body.matchId, first.body.matchId, 'still the running match');
    w.p.clock.set(ms(first.body.finishAt));
    const next = await join(app);
    assert.notEqual(next.body.matchId, first.body.matchId, 'a finished match is no longer current');
    assert.equal(ms(next.body.startAt), nextRoundStart(ms(first.body.finishAt)));
  });

  it('closes joining 3 s before a round, inclusive, to the millisecond', async () => {
    const start = nextRoundStart(NOON) + 60_000;
    const w = await world(start - 3_000);
    assert.equal(ms((await join(liveAs(w, 't2_a'))).body.startAt), start, 'at joinClosesAt: this round');
    w.p.clock.set(start - 2_999);
    assert.equal(ms((await join(liveAs(w, 't2_b'))).body.startAt), start + 60_000, '1 ms later: the next round');
  });

  it("refuses the day's close: the last round starts a minute before it", async () => {
    const closesAt = dayWindow(TODAY).closesAt;
    const w = await world(closesAt - 63_000);
    const last = await join(liveAs(w, 't2_a'));
    assert.equal(ms(last.body.startAt), closesAt - 60_000);
    w.p.clock.set(closesAt - 62_999);
    const late = await join(liveAs(w, 't2_b'));
    assert.deepEqual([late.status, late.body.code], [409, 'DAILY_CLOSED']);
  });

  it('requires sign-in, today’s canonical open post, and respects its rate limit', async () => {
    const w = await world();
    assert.equal((await join(liveAs(w, undefined))).body.code, 'AUTH_REQUIRED');
    const yesterday = await seedDay(w.p, YESTERDAY);
    assert.equal((await join(liveAs(w, 't2_a', yesterday))).body.code, 'DAILY_CLOSED');
    assert.equal((await join(liveAs(w, 't2_a', { ...w.today, postData: { ...w.today.postData, contentHash: '0'.repeat(64) } }))).body.code, 'CHALLENGE_UNAVAILABLE');
    const app = liveAs(w, 't2_r');
    for (let i = 0; i < RATE_LIMITS.join.max; i += 1) assert.equal((await join(app)).status, 200);
    const limited = await join(app);
    assert.deepEqual([limited.status, limited.body.code], [429, 'RATE_LIMITED']);
  });

  it('broadcasts the roster on the match channel', async () => {
    const w = await world();
    const a = await join(liveAs(w, 't2_a'));
    await join(liveAs(w, 't2_b'));
    assert.deepEqual(messages(w, a.body.matchId).at(-1), {
      t: 'roster',
      players: [
        { slot: 0, displayName: 'name_t2_a' },
        { slot: 1, displayName: 'name_t2_b' },
      ],
    });
  });

  it('expires every live key at finish + retention by native TTL, outside the cleanup index (D-038)', async () => {
    const w = await world();
    const app = liveAs(w, 't2_a');
    const a = await join(app);
    w.p.clock.set(ms(a.body.startAt));
    await send(app, a.body.matchId, 0, [64]);
    const deadline = ms(a.body.finishAt) + LIVE_RETENTION_MS;
    const keys = [LiveKeys.match(a.body.matchId), LiveKeys.round(ms(a.body.startAt)), LiveKeys.current('t2_a'), LiveKeys.inputs(a.body.matchId, 0)];
    for (const key of keys) {
      assert.equal(w.p.redis.controls.ttlOf(key), deadline, key);
      assert.equal(await w.p.redis.zScore(Keys.expiryIndex(), key), undefined, key);
    }
    w.p.clock.set(deadline);
    for (const key of keys) assert.equal(w.p.redis.controls.keys(key).length, 0, `${key} is gone at its deadline`);
  });
});

describe('POST /api/live/leave', () => {
  it('frees the slot in the lobby, compacts later slots and broadcasts the roster', async () => {
    const w = await world();
    const [a, b, c] = ['t2_a', 't2_b', 't2_c'].map((id) => liveAs(w, id)) as [Hono, Hono, Hono];
    const joined = await join(a);
    await join(b);
    await join(c);
    const res = await leave(b, joined.body.matchId);
    assert.deepEqual([res.status, res.body], [200, { matchId: joined.body.matchId, left: true }]);
    assert.equal((await join(c)).body.slot, 1, 'the later player moved down');
    assert.equal(await w.p.redis.get(LiveKeys.current('t2_b')), undefined);
    assert.deepEqual(messages(w, joined.body.matchId).at(-1), {
      t: 'roster',
      players: [
        { slot: 0, displayName: 'name_t2_a' },
        { slot: 1, displayName: 'name_t2_c' },
      ],
    });
    assert.equal((await leave(b, joined.body.matchId)).status, 200, 'repeating is harmless');
    assert.equal((await join(liveAs(w, 't2_d'))).body.slot, 2, 'the freed seat is reused');
  });

  it('is refused once joining has closed', async () => {
    const w = await world();
    const app = liveAs(w, 't2_a');
    const joined = await join(app);
    w.p.clock.set(ms(joined.body.joinClosesAt));
    assert.equal((await leave(liveAs(w, 't2_x'), joined.body.matchId)).status, 200, 'still the lobby at joinClosesAt');
    w.p.clock.set(ms(joined.body.joinClosesAt) + 1);
    const res = await leave(app, joined.body.matchId);
    assert.deepEqual([res.status, res.body.code], [409, 'CONFLICT']);
    assert.equal((await join(app)).body.slot, 0, 'still seated');
  });
});

// ------------------------------------------------------------ inputs and snapshot

describe('POST /api/live/inputs', () => {
  const seated = async () => {
    const w = await world();
    const app = liveAs(w, 't2_a');
    const joined = (await join(app)).body;
    return { w, app, joined, start: ms(joined.startAt) };
  };

  it('accepts sample k until start + k*100 + inputGraceMs inclusive, and calls the rest late', async () => {
    const { w, app, joined, start } = await seated();
    w.p.clock.set(sampleDeadline(start, 12));
    const ack = await send(app, joined.matchId, 10, [0, 0, 0, 0, 0]);
    assert.deepEqual([ack.body.accepted, ack.body.late], [[12, 13, 14], [10, 11]]);
    assert.equal(ack.body.serverNow, isoOf(sampleDeadline(start, 12)));
    w.p.clock.set(sampleDeadline(start, 12) + 1);
    assert.deepEqual((await send(app, joined.matchId, 12, [64])).body.late, [12]);
  });

  it('keeps the first value per sample, acknowledges an identical resend and ignores a different one', async () => {
    const { w, app, joined, start } = await seated();
    w.p.clock.set(start);
    assert.deepEqual((await send(app, joined.matchId, 0, [64, 64], [1])).body.accepted, [0, 1]);
    const resent = await send(app, joined.matchId, 0, [64, 0, 32], [1]);
    assert.deepEqual([resent.body.accepted, resent.body.late], [[0, 2], []], 'sample 1 changed, so it is not acknowledged');
    assert.deepEqual(await w.p.redis.hGetAll(LiveKeys.inputs(joined.matchId, 0)), { '0': '64', '1': '64!', '2': '32' });
  });

  it('relays newly stored samples as consecutive runs on the channel', async () => {
    const { w, app, joined, start } = await seated();
    w.p.clock.set(start);
    await send(app, joined.matchId, 3, [7], []);
    w.p.realtime.sent.length = 0;
    await send(app, joined.matchId, 0, [1, 2, 3, 4, 5, 6], [1, 4]);
    assert.deepEqual(messages(w, joined.matchId), [
      { t: 'inputs', slot: 0, from: 0, d: [1, 2, 3], b: [1] },
      { t: 'inputs', slot: 0, from: 4, d: [5, 6], b: [4] },
    ]);
    await send(app, joined.matchId, 0, [1, 2, 3]);
    assert.equal(messages(w, joined.matchId).length, 2, 'nothing new, nothing relayed');
  });

  it('rejects a player without a slot, early inputs and malformed batches', async () => {
    const { w, app, joined, start } = await seated();
    w.p.clock.set(ms(joined.joinClosesAt));
    const early = await send(app, joined.matchId, 0, [64]);
    assert.deepEqual([early.status, early.body.code, early.body.retryAfterMs], [425, 'RUN_TOO_EARLY', 1]);
    w.p.clock.set(start);
    const foreign = await send(liveAs(w, 't2_mallory'), joined.matchId, 0, [64]);
    assert.deepEqual([foreign.status, foreign.body.code], [403, 'RUN_OWNER_MISMATCH']);
    const bad: unknown[] = [
      { matchId: joined.matchId, from: 0, directions: [], builds: [] },
      { matchId: joined.matchId, from: 0, directions: Array<number>(21).fill(0), builds: [] },
      { matchId: joined.matchId, from: 595, directions: [0, 0, 0, 0, 0, 0], builds: [] },
      { matchId: joined.matchId, from: 0, directions: [257], builds: [] },
      { matchId: joined.matchId, from: 0, directions: [1.5], builds: [] },
      { matchId: joined.matchId, from: 0, directions: [0, 0], builds: [2] },
      { matchId: joined.matchId, from: 0, directions: [0, 0], builds: [1, 1] },
      { matchId: joined.matchId, from: -1, directions: [0], builds: [] },
      { matchId: joined.matchId, from: 0, directions: [0], builds: [], slot: 3 },
      { matchId: 'nope', from: 0, directions: [0], builds: [] },
    ];
    for (const body of bad) {
      const res = await call<ApiError>(app, 'POST', '/api/live/inputs', body);
      assert.deepEqual([res.status, res.body.code], [400, 'INPUT_INVALID'], JSON.stringify(body));
    }
    assert.deepEqual(await w.p.redis.hGetAll(LiveKeys.inputs(joined.matchId, 0)), {});
  });

  it('rate-limits input batches to 8 per second', async () => {
    const { w, app, joined, start } = await seated();
    w.p.clock.set(start + 50);
    for (let i = 0; i < RATE_LIMITS.inputs.max; i += 1) assert.equal((await send(app, joined.matchId, i, [64])).status, 200);
    const limited = await send(app, joined.matchId, 9, [64]);
    assert.deepEqual([limited.status, limited.body.code], [429, 'RATE_LIMITED']);
  });
});

describe('GET /api/live/match/:matchId', () => {
  it('recovers stored inputs from any sample, with gaps, phase and confirmedThrough', async () => {
    const w = await world();
    const a = liveAs(w, 't2_a');
    const b = liveAs(w, 't2_b');
    const joined = (await join(a)).body;
    await join(b);
    const start = ms(joined.startAt);
    const lobby = await snapshot(a, joined.matchId);
    assert.deepEqual([lobby.body.phase, lobby.body.confirmedThrough], ['LOBBY', -1]);
    w.p.clock.set(start + 400);
    await send(a, joined.matchId, 0, [10, 11, 12, 13], [2]);
    await send(b, joined.matchId, 2, [20]);
    w.p.clock.set(sampleFinalAt(start, 1) + 1);
    const snap = await snapshot(a, joined.matchId, 1);
    assert.deepEqual(
      [snap.body.phase, snap.body.confirmedThrough, snap.body.players],
      [
        'RUNNING',
        1,
        [
          { slot: 0, displayName: 'name_t2_a', isMe: true },
          { slot: 1, displayName: 'name_t2_b', isMe: false },
        ],
      ]
    );
    assert.deepEqual(snap.body.inputs, [
      { slot: 0, from: 1, directions: [11, 12, 13], builds: [2] },
      { slot: 1, from: 1, directions: [null, 20], builds: [] },
    ]);
    w.p.clock.set(sampleFinalAt(start, 599));
    assert.equal((await snapshot(a, joined.matchId)).body.confirmedThrough, 598, 'not final at its final instant itself');
    w.p.clock.set(sampleFinalAt(start, 599) + 1);
    const done = await snapshot(liveAs(w, undefined), joined.matchId);
    assert.deepEqual([done.body.phase, done.body.confirmedThrough, done.body.players[0]?.isMe], ['FINISHED', 599, false]);
    assert.equal((await snapshot(a, joined.matchId, 600)).body.code, 'INPUT_INVALID');
    assert.equal((await snapshot(a, '1-1')).body.code, 'NOT_FOUND');
  });
});

// ------------------------------------------------------------ results

describe('POST /api/live/result', () => {
  it('scores once from stored inputs for concurrent callers and ranks every player once', async () => {
    const w = await world();
    const ids = ['t2_a', 't2_b', 't2_c', 't2_d'];
    const apps = new Map(ids.map((id) => [id, liveAs(w, id)]));
    const joined = await Promise.all(ids.map((id) => join(apps.get(id)!)));
    const matchId = joined[0]!.body.matchId;
    const start = ms(joined[0]!.body.startAt);
    const slotOf = new Map(joined.map((r, i) => [ids[i]!, r.body.slot]));
    await play(w, apps, matchId, { t2_a: 7, t2_b: 7, t2_c: 3 }, start);

    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs - 1);
    assert.equal((await result(apps.get('t2_a')!, matchId)).body.code, 'RUN_TOO_EARLY');
    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
    stubEngine.calls = 0;
    w.p.realtime.sent.length = 0;
    const replies = await Promise.all(ids.map((id) => result(apps.get(id)!, matchId)));
    assert.ok(replies.every((r) => r.status === 200));
    const [first] = replies;
    assert.ok(replies.every((r) => r.body.finalStateHash === first!.body.finalStateHash));
    const standings = first!.body.standings;
    assert.deepEqual(Object.fromEntries(standings.map((s) => [s.displayName, [s.score, s.place]])), {
      name_t2_a: [7, 1],
      name_t2_b: [7, 1],
      name_t2_c: [3, 3],
      name_t2_d: [0, 4],
    });
    assert.deepEqual(standings.map((s) => s.score), [7, 7, 3, 0], 'ordered by score');
    assert.ok(standings[0]!.slot < standings[1]!.slot, 'ties keep slot order');
    assert.deepEqual(messages(w, matchId).filter((m) => m.t === 'result'), [{ t: 'result', matchId }], 'one result broadcast');
    const me = replies[2]!.body.me;
    assert.deepEqual(me, { slot: slotOf.get('t2_c'), score: 3, personalBest: 3, improved: true, dailyRank: 3, participants: 4, guest: false });
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '7': '2', '3': '1', '0': '1' });
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);

    // Asking again later returns the stored result and changes nothing.
    const again = await result(apps.get('t2_a')!, matchId);
    assert.deepEqual({ ...again.body, me: null }, { ...first!.body, me: null });
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '7': '2', '3': '1', '0': '1' });
  });

  it('keeps each player’s best of many matches on the daily leaderboard', async () => {
    const w = await world();
    const apps = new Map(['t2_a', 't2_b'].map((id) => [id, liveAs(w, id)]));
    const scores = [
      { t2_a: 5, t2_b: 9 },
      { t2_a: 11, t2_b: 2 },
      { t2_a: 4, t2_b: 4 },
    ];
    for (const round of scores) {
      const joined = await Promise.all([...apps.values()].map((app) => join(app)));
      const matchId = joined[0]!.body.matchId;
      const start = ms(joined[0]!.body.startAt);
      await play(w, apps, matchId, round, start);
      w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
      assert.equal((await result(apps.get('t2_a')!, matchId)).status, 200);
      w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs + 1_000);
    }
    w.p.as({ postId: w.today.postId, postData: w.today.postData });
    const board = await call<LeaderboardResponse>(createApp(w.p), 'GET', '/api/leaderboard');
    assert.deepEqual(board.body.rows.map((r) => r.score), [11, 9]);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_a'))) ?? '{}') as { days: string[] };
    assert.deepEqual(profile.days, [TODAY], 'one participation day however many matches');
  });

  it('keeps an excluded player in the match standings but off the leaderboard', async () => {
    const w = await world();
    const apps = new Map(['t2_a', 't2_x'].map((id) => [id, liveAs(w, id)]));
    const joined = await Promise.all([...apps.values()].map((app) => join(app)));
    const matchId = joined[0]!.body.matchId;
    const start = ms(joined[0]!.body.startAt);
    await excludePlayer(w.p, TODAY, 't2_x', 'review', 't2_mod');
    await play(w, apps, matchId, { t2_a: 2, t2_x: 9 }, start);
    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs);
    const res = await result(apps.get('t2_x')!, matchId);
    assert.equal(res.body.standings[0]?.score, 9);
    assert.deepEqual([res.body.me?.dailyRank, res.body.me?.improved], [null, false]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_x'), undefined);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), 2);
  });

  it('ranks the last round of the day on its own day during grace', async () => {
    const closesAt = dayWindow(TODAY).closesAt;
    const w = await world(closesAt - 63_000);
    const apps = new Map([['t2_a', liveAs(w, 't2_a')]]);
    const joined = await join(apps.get('t2_a')!);
    const start = ms(joined.body.startAt);
    assert.equal(start, closesAt - 60_000);
    await play(w, apps, joined.body.matchId, { t2_a: 6 }, start);
    w.p.clock.set(closesAt + LIVE_RULES.resultDelayMs);
    const res = await result(apps.get('t2_a')!, joined.body.matchId);
    assert.deepEqual([res.body.dayKey, res.body.me?.score, res.body.me?.dailyRank], [TODAY, 6, 1]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), 6);
  });

  it('records players who never ask, through the round sweep', async () => {
    const w = await world();
    const apps = new Map(['t2_a', 't2_b'].map((id) => [id, liveAs(w, id)]));
    const joined = await Promise.all([...apps.values()].map((app) => join(app)));
    const start = ms(joined[0]!.body.startAt);
    await play(w, apps, joined[0]!.body.matchId, { t2_a: 3, t2_b: 5 }, start);
    w.p.clock.set(start + 60_000 + LIVE_RULES.resultDelayMs + 240_000);
    assert.deepEqual(await settleFinishedRounds(w.p, stubEngine, w.p.clock.now()), { matches: 1, failed: 0 });
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_b'), 5);
    assert.deepEqual(await settleFinishedRounds(w.p, stubEngine, w.p.clock.now()), { matches: 1, failed: 0 }, 'repeatable');
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '3': '1', '5': '1' });
  });

  it('refuses to score when the engine cannot replay the inputs, ranking nothing', async () => {
    const w = await world();
    const failing: LiveScorer = { replayLiveMatch: () => ({ ok: false, reason: 'INPUT_INVALID', message: 'unreplayable' }) };
    const app = liveAs(w, 't2_a', w.today, failing);
    const joined = await call<LiveJoinResponse>(app, 'POST', '/api/live/join', {});
    w.p.clock.set(ms(joined.body.resultAt));
    const res = await call<ApiError>(app, 'POST', '/api/live/result', { matchId: joined.body.matchId });
    assert.deepEqual([res.status, res.body.code], [404, 'CHALLENGE_UNAVAILABLE']);
    assert.equal(await w.p.redis.get(LiveKeys.result(joined.body.matchId)), undefined);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
  });
});

describe('bootstrap and solo routes under live play', () => {
  it('offers ranked play as live on today’s open daily, and leaves solo ranked starts working', async () => {
    const w = await world();
    const app = createApp(w.p);
    w.p.as({ postId: w.today.postId, postData: w.today.postData, userId: undefined });
    assert.equal((await call<BootstrapResponse>(app, 'GET', '/api/bootstrap')).body.features.ranked, true);
    w.p.as({ userId: 't2_a', username: 'a' });
    const solo = await call<{ challengeId: string }>(app, 'POST', '/api/runs/start', {});
    assert.deepEqual([solo.status, solo.body.challengeId], [200, w.today.manifest.challengeId]);
    const live = await call<LiveJoinResponse>(app, 'POST', '/api/live/join', {});
    assert.equal(live.status, 200);
  });
});
