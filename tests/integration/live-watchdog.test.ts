import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import { LiveKeys, type LiveJoinResponse } from '../../src/shared/contracts/live.ts';
import { Keys, type HealthEntry } from '../../src/shared/contracts/storage.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { runWatchdog } from '../../src/server/jobs/watchdog.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import type { LiveScorer } from '../../src/server/services/live-engine.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import { TODAY, call, world, type World } from './ranking-support.ts';

/** Scores one log per build press, until the shared live engine merges. */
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

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

const liveAs = (w: World, userId: string): Hono =>
  createLiveRoutes(
    { ...w.p, context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: userId }) },
    stubEngine
  );

/** Two players finish a match pressing build 4 and 6 times, and never ask for the result. */
const unclaimedMatch = async (w: World) => {
  const apps = ['t2_a', 't2_b'].map((id) => liveAs(w, id));
  const joined = await Promise.all(apps.map((app) => call<LiveJoinResponse>(app, 'POST', '/api/live/join', {})));
  const { matchId, startAt } = joined[0]!.body;
  const start = ms(startAt);
  w.p.clock.set(start);
  await call(apps[0]!, 'POST', '/api/live/inputs', { matchId, from: 0, directions: [64, 64, 64, 64], builds: [0, 1, 2, 3] });
  await call(apps[1]!, 'POST', '/api/live/inputs', { matchId, from: 0, directions: [0, 0, 0, 0, 0, 0], builds: [0, 1, 2, 3, 4, 5] });
  return { matchId, start };
};

const liveHealth = async (w: World): Promise<HealthEntry | undefined> => {
  const raw = await w.p.redis.hGet(Keys.health(), 'live');
  return raw === undefined ? undefined : (JSON.parse(raw) as HealthEntry);
};

describe('watchdog live settlement', () => {
  it('ranks finished rounds nobody asked a result for, and repeated runs change nothing', async () => {
    const w = await world();
    const { matchId, start } = await unclaimedMatch(w);
    w.p.clock.set(start + 61_000 + 30_000);

    const first = await runWatchdog(w.p, stubEngine);
    assert.deepEqual(first.live, { matches: 1, failed: 0 });
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), 4);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_b'), 6);
    assert.ok(await w.p.redis.get(LiveKeys.result(matchId)));
    assert.deepEqual([(await liveHealth(w))?.ok, (await liveHealth(w))?.detail], [true, '1 finished live match(es) settled, 0 not']);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);

    const snapshot = async () =>
      Promise.all(
        [Keys.leaderboard(TODAY), Keys.buckets(TODAY), Keys.best(TODAY, 't2_a'), Keys.best(TODAY, 't2_b'), Keys.profile('t2_a'), LiveKeys.result(matchId)].map(
          async (key) => [key, await w.p.redis.get(key).catch(() => null), await w.p.redis.hGetAll(key).catch(() => null), await w.p.redis.zRange(key, 0, -1).catch(() => null)]
        )
      );
    const before = await snapshot();
    const broadcasts = w.p.realtime.sent.length;
    w.p.clock.advance(5 * 60_000);
    const second = await runWatchdog(w.p, stubEngine);
    assert.deepEqual(second.live, { matches: 1, failed: 0 }, 'the round is still in the lookback window');
    assert.deepEqual(await snapshot(), before, 'a repeated run writes nothing');
    assert.equal(w.p.realtime.sent.length, broadcasts, 'and broadcasts nothing');

    w.p.clock.advance(10 * 60_000);
    assert.deepEqual((await runWatchdog(w.p, stubEngine)).live, { matches: 0, failed: 0 }, 'old rounds drop out of the window');
  });

  it('reports rounds it cannot score as unhealthy and ranks nothing from them', async () => {
    const w = await world();
    await unclaimedMatch(w);
    w.p.clock.advance(2 * 60_000);
    const failing: LiveScorer = { replayLiveMatch: () => ({ ok: false, reason: 'INPUT_INVALID', message: 'unreplayable' }) };
    const report = await runWatchdog(w.p, failing);
    assert.deepEqual(report.live, { matches: 0, failed: 1 });
    assert.equal((await liveHealth(w))?.ok, false);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0, 'nothing is ranked from a made-up score');
  });
});
