import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { idleFrames } from '../../src/shared/contracts/api.ts';
import { Keys, PROFILE_DAYS_KEPT, REPLAY_SAMPLES_PER_DAY, type BestRecord } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { createFakeClock, createMemoryLog } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import {
  bestExpiresAt,
  commit,
  decodeFrames,
  encodeFrames,
  histogramTotal,
  isBestRecord,
  isExclusionRecord,
  isProfileRecord,
  leaderboardExpiresAt,
  longestConsecutiveRun,
  newProfile,
  putBest,
  queueExclusion,
  queueRankingRemove,
  queueRankingSet,
  rankInHistogram,
  readBest,
  readExclusion,
  readExclusions,
  readHistogram,
  replayExpiresAt,
  storeReplaySample,
  withParticipationDay,
  withTransaction,
} from '../../src/server/storage/index.ts';

const DAY = '2026-12-10';

const setup = () => {
  const clock = createFakeClock(dayWindow(DAY).opensAt + 3_600_000);
  return { clock, redis: createMemoryRedis(clock.now), log: createMemoryLog() };
};

const best = (overrides: Partial<BestRecord> = {}): BestRecord => ({
  userId: 't2_alice',
  dayKey: DAY,
  score: 12,
  runId: 'run00000000000000000001',
  acceptedAt: 5,
  bestHaul: 6,
  bridgesBuilt: 1,
  excluded: false,
  ...overrides,
});

describe('ranking records', () => {
  it('guards best, exclusion and profile shapes', () => {
    assert.equal(isBestRecord(best()), true);
    assert.equal(isBestRecord(best({ score: -1 })), false);
    assert.equal(isBestRecord({ ...best(), excluded: 'no' }), false);
    assert.equal(isExclusionRecord({ reason: 'r', by: 't2_mod', at: 1, restoredAt: null }), true);
    assert.equal(isExclusionRecord({ reason: 'r', by: 't2_mod', at: 1 }), false);
    assert.equal(isProfileRecord(newProfile('t2_alice', 1)), true);
    assert.equal(isProfileRecord({ ...newProfile('t2_alice', 1), days: ['yesterday'] }), false);
  });

  it('stores a best with absolute expiry 30 days after the close and rejects a misfiled one', async () => {
    const deps = setup();
    await putBest(deps.redis, best());
    assert.deepEqual(await readBest(deps, DAY, 't2_alice'), best());
    assert.equal(deps.redis.controls.ttlOf(Keys.best(DAY, 't2_alice')), dayWindow(DAY).closesAt + 30 * DAY_MS);
    assert.equal(await deps.redis.zScore(Keys.expiryIndex(), Keys.best(DAY, 't2_alice')), bestExpiresAt(DAY));
    await deps.redis.set(Keys.best(DAY, 't2_bob'), JSON.stringify(best()));
    assert.equal(await readBest(deps, DAY, 't2_bob'), null);
    assert.equal(deps.log.entries.length, 1);
  });
});

describe('score histogram and competition ranks', () => {
  it('ranks 27, 27, 24 as 1, 1, 3 (L04)', () => {
    const histogram = new Map([
      [27, 2],
      [24, 1],
    ]);
    assert.deepEqual([27, 27, 24].map((s) => rankInHistogram(histogram, s)), [1, 1, 3]);
    assert.equal(rankInHistogram(histogram, 30), 1);
    assert.equal(rankInHistogram(histogram, 0), 4);
    assert.equal(histogramTotal(histogram), 3);
  });

  it('keeps the set, histogram and expiry consistent through set, improve and remove', async () => {
    const deps = setup();
    const apply = (writes: Parameters<typeof commit>[1]) =>
      withTransaction(deps.redis, ['bb:v1:test'], async () => commit(null, writes));
    await apply((tx) => queueRankingSet(tx, DAY, 't2_alice', 12, null));
    await apply((tx) => queueRankingSet(tx, DAY, 't2_bob', 12, null));
    await apply((tx) => queueRankingSet(tx, DAY, 't2_alice', 19, 12));
    assert.deepEqual([...(await readHistogram(deps, DAY))].sort(), [
      [12, 1],
      [19, 1],
    ]);
    assert.equal(await deps.redis.zScore(Keys.leaderboard(DAY), 't2_alice'), 19);
    assert.equal(deps.redis.controls.ttlOf(Keys.leaderboard(DAY)), leaderboardExpiresAt(DAY));
    assert.equal(deps.redis.controls.ttlOf(Keys.buckets(DAY)), leaderboardExpiresAt(DAY));
    await apply((tx) => queueRankingRemove(tx, DAY, 't2_bob', 12));
    assert.deepEqual([...(await readHistogram(deps, DAY))], [[19, 1]], 'zero buckets are ignored');
    assert.equal(await deps.redis.zCard(Keys.leaderboard(DAY)), 1);
  });

  it('skips and logs malformed bucket fields', async () => {
    const deps = setup();
    await deps.redis.hSet(Keys.buckets(DAY), { '5': '2', '07': '1', x: '1', '3': 'many' });
    assert.deepEqual([...(await readHistogram(deps, DAY))], [[5, 2]]);
    assert.equal(deps.log.entries.length, 3);
  });
});

describe('exclusion records', () => {
  it('stores private records per day with absolute expiry', async () => {
    const deps = setup();
    const record = { reason: 'review', by: 't2_mod', at: 9, restoredAt: null };
    await withTransaction(deps.redis, ['bb:v1:test'], async () =>
      commit(null, (tx) => queueExclusion(tx, DAY, 't2_alice', record))
    );
    assert.deepEqual(await readExclusion(deps, DAY, 't2_alice'), record);
    assert.equal(await readExclusion(deps, DAY, 't2_bob'), null);
    assert.deepEqual([...(await readExclusions(deps, DAY))], [['t2_alice', record]]);
    assert.equal(deps.redis.controls.ttlOf(Keys.exclusions(DAY)), bestExpiresAt(DAY));
  });
});

describe('participation days', () => {
  it('appends a day once, keeps days sorted, and never duplicates (L05, R09)', () => {
    const start = newProfile('t2_alice', 1);
    const first = withParticipationDay(start, DAY, 10);
    assert.deepEqual([first.added, first.profile.days, first.profile.lastActiveAt], [true, [DAY], 10]);
    const again = withParticipationDay(first.profile, DAY, 20);
    assert.equal(again.added, false);
    assert.equal(again.profile, first.profile);
  });

  it('slots a late old-day completion in without disturbing the newer day', () => {
    const today = withParticipationDay(newProfile('t2_alice', 1), DAY, 10).profile;
    const late = withParticipationDay(today, addDays(DAY, -1), 20).profile;
    assert.deepEqual(late.days, [addDays(DAY, -1), DAY]);
    assert.equal(late.longestStreak, 2);
    assert.equal(late.lastActiveAt, 20);
  });

  it('keeps the newest PROFILE_DAYS_KEPT days and a finished streak after its days are trimmed', () => {
    let profile = newProfile('t2_alice', 1);
    // A 30-day streak, then every other day for a long time.
    for (let i = 0; i < 30; i += 1) profile = withParticipationDay(profile, addDays(DAY, i), i).profile;
    for (let i = 31; i < 31 + 2 * PROFILE_DAYS_KEPT; i += 2) profile = withParticipationDay(profile, addDays(DAY, i), i).profile;
    assert.equal(profile.days.length, PROFILE_DAYS_KEPT);
    assert.ok(profile.days[0]! > addDays(DAY, 29), 'the streak days themselves are gone');
    assert.equal(profile.longestStreak, 30);
  });

  it('measures a streak at the window edge before trimming', () => {
    let profile = newProfile('t2_alice', 1);
    for (let i = 0; i <= PROFILE_DAYS_KEPT; i += 1) profile = withParticipationDay(profile, addDays(DAY, i), i).profile;
    assert.equal(profile.days.length, PROFILE_DAYS_KEPT);
    assert.equal(profile.longestStreak, PROFILE_DAYS_KEPT + 1);
  });

  it('measures consecutive UTC days across month and year ends', () => {
    assert.equal(longestConsecutiveRun([]), 0);
    assert.equal(longestConsecutiveRun(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-03']), 3);
  });
});

describe('diagnostic replay samples', () => {
  it('round-trips run-length frames', () => {
    const frames = idleFrames().map((f, i) => ({ ...f, direction: i < 10 ? 64 : 256, build: i === 3 }));
    const runs = encodeFrames(frames);
    assert.deepEqual(runs, [
      [64, 0, 3],
      [64, 1, 1],
      [64, 0, 6],
      [256, 0, 590],
    ]);
    assert.deepEqual(decodeFrames(runs), frames);
  });

  it('stores one sample per player per day, replaces it, and stops at the daily bound', async () => {
    const deps = setup();
    const sample = { runId: 'run00000000000000000001', score: 3, inputHash: 'a'.repeat(64), frames: encodeFrames(idleFrames()) };
    assert.equal(await storeReplaySample(deps, DAY, 'u0', sample), 'stored');
    assert.equal(await storeReplaySample(deps, DAY, 'u0', { ...sample, score: 4 }), 'replaced');
    for (let i = 1; i < REPLAY_SAMPLES_PER_DAY; i += 1) assert.equal(await storeReplaySample(deps, DAY, `u${i}`, sample), 'stored');
    assert.equal(await storeReplaySample(deps, DAY, 'late', sample), 'full');
    assert.equal(await deps.redis.get(Keys.replay(DAY, 'late')), undefined);
    assert.equal(deps.redis.controls.ttlOf(Keys.replay(DAY, 'u0')), replayExpiresAt(DAY));
    assert.equal(replayExpiresAt(DAY), dayWindow(DAY).closesAt + 7 * DAY_MS);
  });
});
