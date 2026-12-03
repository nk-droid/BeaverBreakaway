import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keys, RATE_LIMITS, type PostRecord, type RunRecord, type Settings } from '../../src/shared/contracts/storage.ts';
import { createFakeClock, createMemoryLog } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import { expireAtAbsolute, indexExpiry, setWithExpiry } from '../../src/server/storage/expiry.ts';
import { readJson } from '../../src/server/storage/json.ts';
import { consumeRateLimit, rateWindow } from '../../src/server/storage/rate.ts';
import { isPostRecord, isRunRecord, isSettings, isStoredChallenge } from '../../src/server/storage/records.ts';
import { commit, withTransaction } from '../../src/server/storage/transaction.ts';

const HASH = 'a'.repeat(64);

const run = (overrides: Partial<RunRecord> = {}): RunRecord => ({
  runId: 'run00000000000000000001',
  userId: 't2_alice',
  postId: 't3_post',
  dayKey: '2026-12-10',
  challengeId: 'bb-2026-12-10',
  contentHash: HASH,
  rulesVersion: 'bb-rules-1',
  issuedAt: 1_000,
  startAt: 4_000,
  finishAt: 64_000,
  submitBy: 79_000,
  state: 'ISSUED',
  firstReceivedAt: null,
  inputHash: null,
  leaseOwner: null,
  leaseExpiresAt: null,
  receipt: null,
  error: null,
  ...overrides,
});

const post = (overrides: Partial<PostRecord> = {}): PostRecord => ({
  postId: 't3_post',
  dayKey: '2026-12-10',
  challengeId: 'bb-2026-12-10',
  contentHash: HASH,
  rulesVersion: 'bb-rules-1',
  canonical: true,
  removedAt: null,
  ...overrides,
});

describe('record guards', () => {
  it('accept complete records', () => {
    const settings: Settings = { schemaVersion: 1, publishingEnabled: false, launchDay: null, initializedAt: 5 };
    assert.equal(isSettings(settings), true);
    assert.equal(isPostRecord(post()), true);
    assert.equal(isRunRecord(run()), true);
    assert.equal(
      isRunRecord(
        run({
          state: 'ACCEPTED',
          firstReceivedAt: 70_000,
          inputHash: HASH,
          receipt: {
            runId: 'run00000000000000000001',
            challengeId: 'bb-2026-12-10',
            score: 12,
            bestHaul: 8,
            bridgesBuilt: 1,
            spentLogs: 3,
            finalStateHash: HASH,
            inputHash: HASH,
            acceptedAt: '2026-12-10T00:01:10.000Z',
            personalBest: 12,
            improved: true,
          },
        })
      ),
      true
    );
    assert.equal(isStoredChallenge({ manifest: {}, frozenAt: 1, voided: { reason: 'r', by: 'm', at: 2 } }), true);
  });

  it('reject wrong types, missing fields, unknown states and unsupported rules', () => {
    assert.equal(isSettings({ schemaVersion: 2, publishingEnabled: false, launchDay: null, initializedAt: 5 }), false);
    assert.equal(isPostRecord(post({ dayKey: '2026-02-30' })), false);
    assert.equal(isPostRecord({ ...post(), canonical: 'yes' }), false);
    assert.equal(isRunRecord(run({ state: 'PAUSED' as RunRecord['state'] })), false);
    assert.equal(isRunRecord(run({ runId: 'short' })), false);
    assert.equal(isRunRecord(run({ rulesVersion: 'bb-rules-0' as RunRecord['rulesVersion'] })), false);
    assert.equal(isRunRecord(run({ finishAt: 1.5 })), false);
    const { submitBy: _omitted, ...missing } = run();
    assert.equal(isRunRecord(missing), false);
    assert.equal(isRunRecord(run({ error: { code: 'NOPE', message: 'x', retryable: false } as never })), false);
    assert.equal(isStoredChallenge({ manifest: [], frozenAt: 1, voided: null }), false);
    assert.equal(isStoredChallenge({ manifest: {}, frozenAt: 1, voided: { reason: 'r' } }), false);
  });
});

describe('validated JSON reads', () => {
  const deps = () => {
    const log = createMemoryLog();
    return { redis: createMemoryRedis(() => 0), log };
  };

  it('returns a valid record and null for a missing key', async () => {
    const d = deps();
    await d.redis.set(Keys.post('t3_post'), JSON.stringify(post()));
    assert.deepEqual(await readJson(d, Keys.post('t3_post'), 'post', isPostRecord), post());
    assert.equal(await readJson(d, Keys.post('t3_none'), 'post', isPostRecord), null);
    assert.equal(d.log.entries.length, 0);
  });

  it('treats corrupt JSON and wrong shapes as missing and logs only the record kind', async () => {
    const d = deps();
    await d.redis.set(Keys.active('t2_secret_user'), '{not json');
    await d.redis.set(Keys.post('t3_post'), JSON.stringify({ ...post(), contentHash: 'short' }));
    assert.equal(await readJson(d, Keys.active('t2_secret_user'), 'active', isRunRecord), null);
    assert.equal(await readJson(d, Keys.post('t3_post'), 'post', isPostRecord), null);
    assert.deepEqual(
      d.log.entries.map((e) => [e.action, e.status, e.error]),
      [
        ['storage.read', 'warn', 'corrupt active: not JSON'],
        ['storage.read', 'warn', 'corrupt post: invalid shape'],
      ]
    );
    assert.ok(!JSON.stringify(d.log.entries).includes('t2_secret_user'), 'keys with user IDs are never logged');
  });

  it('propagates Redis failures instead of treating them as missing', async () => {
    const d = deps();
    d.redis.controls.failNext(1);
    await assert.rejects(readJson(d, Keys.settings(), 'settings', isSettings));
  });
});

describe('absolute expiry', () => {
  it('sets the absolute deadline and indexes the key for cleanup', async () => {
    const clock = createFakeClock(10_000);
    const redis = createMemoryRedis(clock.now);
    await redis.set('bb:v1:x', '1');
    await expireAtAbsolute(redis, 'bb:v1:x', 50_000);
    assert.equal(redis.controls.ttlOf('bb:v1:x'), 50_000);
    assert.equal(await redis.zScore(Keys.expiryIndex(), 'bb:v1:x'), 50_000);
    clock.set(49_999);
    assert.equal(await redis.get('bb:v1:x'), '1');
    clock.set(50_000);
    assert.equal(await redis.get('bb:v1:x'), undefined);
  });

  it('never extends retention when a record is rewritten later (L10)', async () => {
    const clock = createFakeClock(10_000);
    const redis = createMemoryRedis(clock.now);
    await setWithExpiry(redis, 'bb:v1:rec', 'v1', 90_000);
    clock.set(80_000);
    await setWithExpiry(redis, 'bb:v1:rec', 'v2', 90_000);
    assert.equal(redis.controls.ttlOf('bb:v1:rec'), 90_000);
    assert.equal(await redis.zScore(Keys.expiryIndex(), 'bb:v1:rec'), 90_000);
    clock.set(90_000);
    assert.equal(await redis.get('bb:v1:rec'), undefined);
  });

  it('queues inside a transaction and applies with the commit', async () => {
    const redis = createMemoryRedis(() => 0);
    const result = await withTransaction(redis, ['bb:v1:t'], async () =>
      commit(null, async (tx) => {
        await setWithExpiry(tx, 'bb:v1:t', 'v', 70_000);
        await tx.set('bb:v1:u', 'w');
        await expireAtAbsolute(tx, 'bb:v1:u', 80_000);
      })
    );
    assert.equal(result.status, 'committed');
    assert.equal(redis.controls.ttlOf('bb:v1:t'), 70_000);
    assert.equal(redis.controls.ttlOf('bb:v1:u'), 80_000);
    assert.deepEqual(
      (await redis.zRange(Keys.expiryIndex(), 0, -1)).map((r) => [r.member, r.score]),
      [
        ['bb:v1:t', 70_000],
        ['bb:v1:u', 80_000],
      ]
    );
  });

  it('refuses a non-integer or non-positive instant', async () => {
    const redis = createMemoryRedis(() => 0);
    await assert.rejects(expireAtAbsolute(redis, 'k', 1.5));
    await assert.rejects(indexExpiry(redis, 'k', 0));
  });
});

describe('fixed-window rate limits', () => {
  const WINDOW = RATE_LIMITS.start.windowMs;

  it('aligns windows to multiples of the window length', () => {
    assert.deepEqual(rateWindow('start', 3 * WINDOW + 5), { start: 3 * WINDOW, end: 4 * WINDOW });
    assert.deepEqual(rateWindow('submit', 61_000), { start: 60_000, end: 120_000 });
  });

  it('allows 12 starts per window, then refuses with the time to the next window', async () => {
    const clock = createFakeClock(100 * WINDOW + 1_000);
    const deps = { redis: createMemoryRedis(clock.now) };
    for (let i = 1; i <= RATE_LIMITS.start.max; i += 1) {
      const decision = await consumeRateLimit(deps, 'start', 't2_alice', clock.now());
      assert.deepEqual([decision.allowed, decision.count], [true, i]);
    }
    clock.set(101 * WINDOW - 250);
    const refused = await consumeRateLimit(deps, 'start', 't2_alice', clock.now());
    assert.deepEqual(refused, { allowed: false, count: 13, resetAt: 101 * WINDOW, retryAfterMs: 250 });
    // Another user and another kind have their own counters.
    assert.equal((await consumeRateLimit(deps, 'start', 't2_bob', clock.now())).allowed, true);
    assert.equal((await consumeRateLimit(deps, 'submit', 't2_alice', clock.now())).allowed, true);
    clock.set(101 * WINDOW);
    assert.deepEqual(await consumeRateLimit(deps, 'start', 't2_alice', clock.now()), {
      allowed: true,
      count: 1,
      resetAt: 102 * WINDOW,
      retryAfterMs: 0,
    });
  });

  it('gives each window counter an absolute expiry at the window end', async () => {
    const clock = createFakeClock(7 * WINDOW + 42);
    const redis = createMemoryRedis(clock.now);
    await consumeRateLimit({ redis }, 'start', 't2_alice', clock.now());
    const key = Keys.rate('start', 't2_alice', 7 * WINDOW);
    assert.equal(redis.controls.ttlOf(key), 8 * WINDOW);
    assert.equal(await redis.zScore(Keys.expiryIndex(), key), 8 * WINDOW);
    clock.set(8 * WINDOW);
    assert.equal(await redis.get(key), undefined);
  });
});
