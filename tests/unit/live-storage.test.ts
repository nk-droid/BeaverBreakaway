import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIVE_RETENTION_MS, LiveKeys, type LiveMatchRecord } from '../../src/shared/contracts/live.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { createMemoryLog } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import {
  LIVE_MATCH_ID,
  decodeSample,
  encodeSample,
  isLiveMatchRecord,
  liveExpiresAt,
  liveMatchId,
  putLiveResultOnce,
  putMatch,
  readLiveResult,
  readMatch,
  readRoundRooms,
  readSlotInputs,
  storeFirstSamples,
} from '../../src/server/storage/live.ts';

const START = 1_765_368_000_000;

const match = (overrides: Partial<LiveMatchRecord> = {}): LiveMatchRecord => ({
  matchId: liveMatchId(START, 0),
  dayKey: '2026-12-10',
  challengeId: 'bb-2026-12-10',
  contentHash: 'a'.repeat(64),
  rulesVersion: 'bb-live-1',
  roundStartMs: START,
  roomIndex: 0,
  slots: [{ userId: 't2_a', displayName: 'A', joinedAt: START - 10_000 }],
  ...overrides,
});

const setup = () => ({ redis: createMemoryRedis(() => 0), log: createMemoryLog() });

describe('live match records', () => {
  it('uses deterministic round-room IDs', () => {
    assert.equal(liveMatchId(START, 3), `${START}-3`);
    assert.ok(LIVE_MATCH_ID.test(liveMatchId(START, 3)));
    assert.ok(!LIVE_MATCH_ID.test('../../settings'));
  });

  it('round-trips a record with absolute native expiry finish + retention, outside the cleanup index', async () => {
    const deps = setup();
    await putMatch(deps.redis, match());
    assert.deepEqual(await readMatch(deps, match().matchId), match());
    const deadline = START + 60_000 + LIVE_RETENTION_MS;
    assert.equal(liveExpiresAt(START), deadline);
    assert.equal(deps.redis.controls.ttlOf(LiveKeys.match(match().matchId)), deadline);
    assert.equal(await deps.redis.zScore(Keys.expiryIndex(), LiveKeys.match(match().matchId)), undefined);
  });

  it('rejects malformed records and misfiled IDs', async () => {
    const deps = setup();
    assert.equal(isLiveMatchRecord(match({ rulesVersion: 'bb-rules-1' as never })), false);
    assert.equal(isLiveMatchRecord(match({ slots: Array.from({ length: 9 }, () => match().slots[0]!) })), false);
    assert.equal(isLiveMatchRecord({ ...match(), slots: [{ userId: '', displayName: 'x', joinedAt: 1 }] }), false);
    await deps.redis.set(LiveKeys.match(liveMatchId(START, 1)), JSON.stringify(match()));
    assert.equal(await readMatch(deps, liveMatchId(START, 1)), null);
    assert.equal(await readMatch(deps, 'not-a-match'), null);
  });

  it('lists a round’s rooms in room order', async () => {
    const deps = setup();
    await deps.redis.zAdd(LiveKeys.round(START), { member: liveMatchId(START, 1), score: 1 }, { member: liveMatchId(START, 0), score: 0 });
    assert.deepEqual(await readRoundRooms(deps.redis, START), [
      { matchId: liveMatchId(START, 0), roomIndex: 0 },
      { matchId: liveMatchId(START, 1), roomIndex: 1 },
    ]);
  });
});

describe('live inputs', () => {
  it('encodes a sample as its direction with "!" for a build', () => {
    assert.equal(encodeSample(64, false), '64');
    assert.equal(encodeSample(256, true), '256!');
    assert.deepEqual(decodeSample(7, '256!'), { sample: 7, direction: 256, build: true });
    assert.equal(decodeSample(7, '257'), null);
    assert.equal(decodeSample(7, 'x'), null);
    assert.equal(decodeSample(7, undefined), null);
  });

  it('keeps the first value per sample and reports what was already held', async () => {
    const { redis } = setup();
    const first = await storeFirstSamples(redis, match().matchId, 0, new Map([[0, '64'], [1, '64!']]));
    assert.deepEqual([first.stored, [...first.existing]], [[0, 1], []]);
    const again = await storeFirstSamples(redis, match().matchId, 0, new Map([[1, '0'], [2, '128']]));
    assert.deepEqual(again.stored, [2]);
    assert.deepEqual([...again.existing], [[1, '64!']]);
    assert.deepEqual([...(await readSlotInputs(redis, match().matchId, 0)).values()], [
      { sample: 0, direction: 64, build: false },
      { sample: 1, direction: 64, build: true },
      { sample: 2, direction: 128, build: false },
    ]);
  });

  it('drops stored values that are not valid samples', async () => {
    const { redis } = setup();
    await redis.hSet(LiveKeys.inputs(match().matchId, 1), { '3': '32', '600': '1', '04': '1', x: '1', '5': 'bad' });
    assert.deepEqual([...(await readSlotInputs(redis, match().matchId, 1)).keys()], [3]);
  });
});

describe('live results', () => {
  it('is written once, so concurrent scorers keep a single result', async () => {
    const deps = setup();
    const result = { matchId: match().matchId, dayKey: '2026-12-10', standings: [], finalStateHash: 'h1' };
    const outcomes = await Promise.all([
      putLiveResultOnce(deps.redis, result, START),
      putLiveResultOnce(deps.redis, { ...result, finalStateHash: 'h2' }, START),
    ]);
    assert.deepEqual(outcomes.sort(), [false, true]);
    const stored = await readLiveResult(deps, match().matchId);
    assert.ok(stored);
    assert.ok(['h1', 'h2'].includes(stored.finalStateHash));
    assert.equal(deps.redis.controls.ttlOf(LiveKeys.result(match().matchId)), liveExpiresAt(START));
    assert.equal(await deps.redis.zScore(Keys.expiryIndex(), LiveKeys.result(match().matchId)), undefined);
  });
});
