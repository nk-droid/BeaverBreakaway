import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RUN_ID_PATTERN } from '../../src/shared/contracts/api.ts';
import { Keys, type BestRecord, type ProfileRecord } from '../../src/shared/contracts/storage.ts';
import { dayWindow } from '../../src/shared/contracts/time.ts';
import { checkRankingInvariants, excludePlayer, liveSourceId, recordLiveScore } from '../../src/server/services/ranking.ts';
import { TODAY, world, type World } from './ranking-support.ts';

const MATCH = '1765368000000-0';

const record = (w: World, userId: string, score: number, match = MATCH, slot = 0) =>
  recordLiveScore(w.p, {
    day: TODAY,
    userId,
    sourceId: liveSourceId(match, slot),
    score,
    bestHaul: Math.min(score, 12),
    bridgesBuilt: 0,
    challengeId: w.today.manifest.challengeId,
  });

const best = async (w: World, userId: string): Promise<BestRecord | null> =>
  JSON.parse((await w.p.redis.get(Keys.best(TODAY, userId))) ?? 'null') as BestRecord | null;

describe('recordLiveScore', () => {
  it('names each live slot with a run-shaped source ID', () => {
    assert.match(liveSourceId(MATCH, 7), RUN_ID_PATTERN);
    assert.notEqual(liveSourceId(MATCH, 1), liveSourceId(MATCH, 2));
  });

  it('records a first score as the daily best, ranked, with participation', async () => {
    const w = await world();
    const outcome = await record(w, 't2_a', 9);
    assert.deepEqual(outcome, { status: 'committed', value: { kind: 'recorded', improved: true, personalBest: 9 }, attempts: 1 });
    assert.deepEqual([(await best(w, 't2_a'))?.score, (await best(w, 't2_a'))?.runId], [9, liveSourceId(MATCH, 0)]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), 9);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '9': '1' });
    const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_a'))) ?? '{}') as ProfileRecord;
    assert.deepEqual(profile.days, [TODAY]);
    assert.deepEqual((await w.p.redis.zRange(Keys.userDays('t2_a'), 0, -1)).map((r) => r.member), [TODAY]);
  });

  it('is idempotent per slot and keeps the best of many matches', async () => {
    const w = await world();
    await record(w, 't2_a', 9);
    const keys = async () => [await w.p.redis.get(Keys.best(TODAY, 't2_a')), await w.p.redis.hGetAll(Keys.buckets(TODAY))];
    const before = await keys();
    const repeat = await record(w, 't2_a', 9);
    assert.deepEqual(repeat, { status: 'aborted', value: { kind: 'unchanged', personalBest: 9 }, attempts: 1 });
    assert.deepEqual(await keys(), before, 'a repeat writes nothing');
    const lower = await record(w, 't2_a', 4, '1765368060000-0', 2);
    assert.equal(lower.status === 'aborted' && lower.value.kind, 'unchanged');
    const higher = await record(w, 't2_a', 15, '1765368120000-1', 5);
    assert.deepEqual(higher.status === 'committed' && higher.value, { kind: 'recorded', improved: true, personalBest: 15 });
    assert.equal((await best(w, 't2_a'))?.runId, liveSourceId('1765368120000-1', 5));
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '9': '0', '15': '1' });
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });

  it('never double-counts concurrent records of the same slot', async () => {
    const w = await world();
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => record(w, 't2_a', 12)));
    assert.equal(outcomes.filter((o) => o.status === 'committed').length, 1);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '12': '1' });
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });

  it('records nothing for an excluded player, a voided day, or after the day is final', async () => {
    const w = await world();
    await excludePlayer(w.p, TODAY, 't2_x', 'review', 't2_mod');
    const excluded = await record(w, 't2_x', 9);
    assert.deepEqual(excluded.status === 'aborted' && excluded.value, { kind: 'skipped', reason: 'excluded' });
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_x'), undefined);

    const challengeKey = Keys.challenge(w.today.manifest.challengeId);
    const challenge = JSON.parse((await w.p.redis.get(challengeKey)) ?? '{}') as object;
    await w.p.redis.set(challengeKey, JSON.stringify({ ...challenge, voided: { reason: 'defect', by: 't2_mod', at: 1 } }));
    const voided = await record(w, 't2_v', 9);
    assert.deepEqual(voided.status === 'aborted' && voided.value, { kind: 'skipped', reason: 'voided' });
    await w.p.redis.set(challengeKey, JSON.stringify(challenge));

    w.p.clock.set(dayWindow(TODAY).finalizesAt + 1);
    const late = await record(w, 't2_late', 9);
    assert.deepEqual(late.status === 'aborted' && late.value, { kind: 'skipped', reason: 'final' });
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
  });
});
