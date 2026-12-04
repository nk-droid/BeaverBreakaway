import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keys, RATE_LIMITS } from '../../src/shared/contracts/storage.ts';
import { createFakeClock } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import { UNINDEXED_BELOW_MS, consumeRateLimit } from '../../src/server/storage/rate.ts';
import { commit, withTransaction } from '../../src/server/storage/transaction.ts';

describe('hSetNX (D-038)', () => {
  it('sets an absent field and reports true', async () => {
    const redis = createMemoryRedis(() => 0);
    assert.equal(await redis.hSetNX('h', 'a', '1'), true);
    assert.equal(await redis.hGet('h', 'a'), '1');
  });

  it('leaves an existing field untouched and reports false (first write wins)', async () => {
    const redis = createMemoryRedis(() => 0);
    await redis.hSet('h', { a: 'first' });
    assert.equal(await redis.hSetNX('h', 'a', 'second'), false);
    assert.equal(await redis.hGet('h', 'a'), 'first');
    assert.equal(await redis.hSetNX('h', 'b', 'other field'), true);
    assert.deepEqual(await redis.hGetAll('h'), { a: 'first', b: 'other field' });
  });

  it('invalidates a WATCH only when it actually writes', async () => {
    const redis = createMemoryRedis(() => 0);
    await redis.hSet('h', { a: '1' });
    const refused = await withTransaction(redis, ['h'], async (n) => {
      if (n === 1) await redis.hSetNX('h', 'a', 'no-op');
      return commit(n, async (tx) => tx.set('x', 'y'));
    });
    assert.deepEqual([refused.status, refused.status === 'committed' && refused.value], ['committed', 1]);
    const written = await withTransaction(redis, ['h'], async (n) => {
      if (n === 1) await redis.hSetNX('h', 'b', 'new');
      return commit(n, async (tx) => tx.set('x', 'z'));
    });
    assert.deepEqual([written.status, written.status === 'committed' && written.value], ['committed', 2], 'the write forced a retry');
  });

  it('fails like any other command during an outage', async () => {
    const redis = createMemoryRedis(() => 0);
    redis.controls.failNext(1);
    await assert.rejects(redis.hSetNX('h', 'a', '1'));
  });
});

describe('live rate limits (D-038)', () => {
  it('allows 8 input batches per second and keeps their counters out of the cleanup index', async () => {
    const clock = createFakeClock(1_000_000);
    const redis = createMemoryRedis(clock.now);
    for (let i = 0; i < RATE_LIMITS.inputs.max; i += 1) assert.equal((await consumeRateLimit({ redis }, 'inputs', 'u', clock.now())).allowed, true);
    const refused = await consumeRateLimit({ redis }, 'inputs', 'u', clock.now() + 400);
    assert.deepEqual([refused.allowed, refused.retryAfterMs], [false, 600]);
    const key = Keys.rate('inputs', 'u', 1_000_000);
    assert.equal(redis.controls.ttlOf(key), 1_001_000);
    assert.equal(await redis.zScore(Keys.expiryIndex(), key), undefined);
    assert.ok(RATE_LIMITS.inputs.windowMs < UNINDEXED_BELOW_MS);
    clock.set(1_001_000);
    assert.equal((await consumeRateLimit({ redis }, 'inputs', 'u', clock.now())).allowed, true);
  });

  it('allows 20 joins per 10 minutes, indexed like other long windows', async () => {
    const redis = createMemoryRedis(() => 0);
    for (let i = 0; i < RATE_LIMITS.join.max; i += 1) assert.equal((await consumeRateLimit({ redis }, 'join', 'u', 5)).allowed, true);
    assert.equal((await consumeRateLimit({ redis }, 'join', 'u', 5)).allowed, false);
    assert.equal(await redis.zScore(Keys.expiryIndex(), Keys.rate('join', 'u', 0)), 600_000);
    assert.equal((await consumeRateLimit({ redis }, 'start', 'u', 5)).allowed, true, 'joins do not spend the solo start budget');
  });
});
