import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { RedisPort, RedisTx } from '../../src/shared/contracts/platform.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import { abort, commit, withTransaction } from '../../src/server/storage/transaction.ts';

/** Memory Redis whose transactions record their lifecycle calls. */
const spiedRedis = (): { redis: ReturnType<typeof createMemoryRedis>; port: RedisPort; calls: string[] } => {
  const redis = createMemoryRedis(() => 1_000);
  const calls: string[] = [];
  const port: RedisPort = {
    ...redis,
    watch: async (...keys) => {
      const tx = await redis.watch(...keys);
      calls.push(`watch:${keys.join(',')}`);
      const spied: RedisTx = {
        ...tx,
        multi: async () => {
          calls.push('multi');
          await tx.multi();
        },
        exec: async () => {
          const outcome = await tx.exec();
          calls.push(`exec:${outcome}`);
          return outcome;
        },
        discard: async () => {
          calls.push('discard');
          await tx.discard();
        },
        unwatch: async () => {
          calls.push('unwatch');
          await tx.unwatch();
        },
      };
      return spied;
    },
  };
  return { redis, port, calls };
};

describe('withTransaction', () => {
  it('commits queued writes on the first try', async () => {
    const { redis, port, calls } = spiedRedis();
    const result = await withTransaction(port, ['k'], async (n) =>
      commit(`try ${n}`, async (tx) => {
        await tx.set('k', 'v');
        await tx.incrBy('n', 2);
      })
    );
    assert.deepEqual(result, { status: 'committed', value: 'try 1', attempts: 1 });
    assert.equal(await redis.get('k'), 'v');
    assert.equal(await redis.get('n'), '2');
    assert.deepEqual(calls, ['watch:k', 'multi', 'exec:committed']);
  });

  it('releases the watch and writes nothing on abort', async () => {
    const { redis, port, calls } = spiedRedis();
    const result = await withTransaction(port, ['k'], async () => abort('busy'));
    assert.deepEqual(result, { status: 'aborted', value: 'busy', attempts: 1 });
    assert.deepEqual(calls, ['watch:k', 'unwatch']);
    assert.equal(redis.controls.size(), 0);
  });

  it('re-runs the attempt after a conflict and reads fresh state', async () => {
    const { redis, port, calls } = spiedRedis();
    await redis.set('counter', '1');
    const result = await withTransaction(port, ['counter'], async (n) => {
      const current = Number(await redis.get('counter'));
      // A concurrent writer changes the watched key during the first try only.
      if (n === 1) await redis.set('counter', '10');
      return commit(current, async (tx) => {
        await tx.set('counter', String(current + 1));
      });
    });
    assert.deepEqual(result, { status: 'committed', value: 10, attempts: 2 });
    assert.equal(await redis.get('counter'), '11');
    assert.deepEqual(calls, ['watch:counter', 'multi', 'exec:conflict', 'watch:counter', 'multi', 'exec:committed']);
  });

  it('reports exhausted conflicts distinctly after maxRetries + 1 tries', async () => {
    const { redis, port, calls } = spiedRedis();
    let tries = 0;
    const result = await withTransaction(
      port,
      ['hot'],
      async () => {
        tries += 1;
        await redis.set('hot', String(tries));
        return commit('never', async (tx) => {
          await tx.set('mine', 'x');
        });
      },
      { maxRetries: 3 }
    );
    assert.deepEqual(result, { status: 'conflict', attempts: 4 });
    assert.equal(tries, 4);
    assert.equal(await redis.get('mine'), undefined);
    assert.equal(calls.filter((c) => c === 'exec:conflict').length, 4);
  });

  it('makes exactly one try when maxRetries is 0', async () => {
    const { redis, port } = spiedRedis();
    const result = await withTransaction(
      port,
      ['hot'],
      async () => {
        await redis.set('hot', 'changed');
        return commit(null, async () => {});
      },
      { maxRetries: 0 }
    );
    assert.deepEqual(result, { status: 'conflict', attempts: 1 });
  });

  it('unwatches and rethrows when the attempt throws', async () => {
    const { port, calls } = spiedRedis();
    await assert.rejects(
      withTransaction(port, ['k'], async () => {
        throw new Error('read failed');
      }),
      /read failed/
    );
    assert.deepEqual(calls, ['watch:k', 'unwatch']);
  });

  it('discards and applies nothing when the writes callback throws after MULTI', async () => {
    const { redis, port, calls } = spiedRedis();
    await assert.rejects(
      withTransaction(port, ['k'], async () =>
        commit(null, async (tx) => {
          await tx.set('k', 'half');
          throw new Error('bad write');
        })
      ),
      /bad write/
    );
    assert.deepEqual(calls, ['watch:k', 'multi', 'discard']);
    assert.equal(await redis.get('k'), undefined);
  });

  it('rethrows a failed EXEC (never a conflict) after a best-effort discard', async () => {
    const { redis, port, calls } = spiedRedis();
    redis.controls.failNextExec('before-apply');
    await assert.rejects(
      withTransaction(port, ['k'], async () =>
        commit(null, async (tx) => {
          await tx.set('k', 'v');
        })
      ),
      /exec failed/
    );
    assert.deepEqual(calls, ['watch:k', 'multi', 'discard']);
    assert.equal(await redis.get('k'), undefined);
  });

  it('propagates a failed WATCH without calling the attempt', async () => {
    const { redis, port } = spiedRedis();
    redis.controls.failNext(1);
    let called = false;
    await assert.rejects(
      withTransaction(port, ['k'], async () => {
        called = true;
        return abort(null);
      })
    );
    assert.equal(called, false);
  });

  it('swallows a failing release so the abort value still returns', async () => {
    const redis = createMemoryRedis(() => 0);
    const port: RedisPort = {
      ...redis,
      watch: async (...keys) => ({
        ...(await redis.watch(...keys)),
        unwatch: async () => {
          throw new Error('unwatch lost');
        },
      }),
    };
    assert.deepEqual(await withTransaction(port, ['k'], async () => abort(7)), {
      status: 'aborted',
      value: 7,
      attempts: 1,
    });
  });

  it('refuses to run without watched keys', async () => {
    const { port } = spiedRedis();
    await assert.rejects(withTransaction(port, [], async () => abort(null)), /at least one watched key/);
  });

  it('never loses or double-applies an update under concurrent read-modify-write (property)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 4 }), async (workers, maxRetries) => {
        const redis = createMemoryRedis(() => 0);
        const increment = () =>
          withTransaction(
            redis,
            ['counter'],
            async () => {
              const current = Number((await redis.get('counter')) ?? '0');
              return commit(current + 1, async (tx) => {
                await tx.set('counter', String(current + 1));
              });
            },
            { maxRetries }
          );
        const results = await Promise.all(Array.from({ length: workers }, increment));
        const committed = results.filter((r) => r.status === 'committed').length;
        assert.ok(results.every((r) => r.status === 'committed' || r.status === 'conflict'));
        assert.ok(committed >= 1, 'some writer always wins');
        assert.equal(Number((await redis.get('counter')) ?? '0'), committed);
        // Every committed writer saw a distinct value: no two commits from the same read.
        const values = results.flatMap((r) => (r.status === 'committed' ? [r.value] : []));
        assert.equal(new Set(values).size, committed);
        if (maxRetries + 1 >= workers) assert.equal(committed, workers, 'enough retries let everyone commit');
      }),
      { numRuns: 60 }
    );
  });
});
