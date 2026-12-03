import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFakeClock } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';

describe('memory redis (test double for the Devvit adapter)', () => {
  it('commits a watched transaction when nothing changed', async () => {
    const redis = createMemoryRedis(() => 0);
    await redis.set('k', '1');
    const tx = await redis.watch('k');
    await tx.multi();
    await tx.incrBy('k', 4);
    await tx.zAdd('z', { member: 'a', score: 3 });
    assert.equal(await tx.exec(), 'committed');
    assert.equal(await redis.get('k'), '5');
    assert.equal(await redis.zScore('z', 'a'), 3);
  });

  it('reports a conflict and applies nothing when a watched key changed', async () => {
    const redis = createMemoryRedis(() => 0);
    await redis.set('k', '1');
    const tx = await redis.watch('k');
    await redis.set('k', 'outside');
    await tx.multi();
    await tx.set('k', 'inside');
    await tx.set('other', 'x');
    assert.equal(await tx.exec(), 'conflict');
    assert.equal(await redis.get('k'), 'outside');
    assert.equal(await redis.get('other'), undefined);
  });

  it('detects a watched key that was created or deleted', async () => {
    const redis = createMemoryRedis(() => 0);
    const tx = await redis.watch('absent');
    await redis.set('absent', 'now present');
    await tx.multi();
    await tx.set('absent', 'mine');
    assert.equal(await tx.exec(), 'conflict');
  });

  it('honours NX and absolute expiry on the injected clock', async () => {
    const clock = createFakeClock(1_000);
    const redis = createMemoryRedis(clock.now);
    assert.equal(await redis.set('a', '1', { nx: true, expireAtMs: 5_000 }), true);
    assert.equal(await redis.set('a', '2', { nx: true }), false);
    clock.set(4_999);
    assert.equal(await redis.get('a'), '1');
    clock.set(5_000);
    assert.equal(await redis.get('a'), undefined);
  });

  it('orders sorted sets by score then member and slices like ZRANGE', async () => {
    const redis = createMemoryRedis(() => 0);
    await redis.zAdd('lb', { member: 'b', score: 27 }, { member: 'a', score: 27 }, { member: 'c', score: 24 });
    assert.deepEqual((await redis.zRange('lb', 0, -1, { reverse: true })).map((r) => r.member), ['b', 'a', 'c']);
    assert.deepEqual((await redis.zRangeByScore('lb', 25, 30, 10)).map((r) => r.member), ['a', 'b']);
  });

  it('can simulate outages and lost exec responses', async () => {
    const redis = createMemoryRedis(() => 0);
    redis.controls.failNext(1);
    await assert.rejects(redis.get('x'));
    const tx = await redis.watch('x');
    await tx.multi();
    await tx.set('x', 'applied');
    redis.controls.failNextExec('after-apply');
    await assert.rejects(tx.exec());
    assert.equal(await redis.get('x'), 'applied');
  });
});
