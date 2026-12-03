import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { readCleanupCursor, runCleanup } from '../../src/server/services/cleanup.ts';
import { ensureDailyPublished } from '../../src/server/services/publication.ts';
import { Keys, Retention } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { CRON, LAUNCH, at, setup } from './ops-helpers.ts';

const NOW = at('2027-03-01', 2, 17);

/** Expired keys are indexed but have no native TTL here, so only cleanup removes them. */
const seed = async (p: TestPlatform, expired: number, live: number): Promise<{ old: string[]; fresh: string[] }> => {
  const old: string[] = [];
  const fresh: string[] = [];
  for (let i = 0; i < expired; i += 1) {
    const key = Keys.run(`expiredrun${String(i).padStart(10, '0')}`);
    await p.redis.set(key, JSON.stringify({ i }));
    await p.redis.zAdd(Keys.expiryIndex(), { member: key, score: NOW - DAY_MS + i });
    old.push(key);
  }
  for (let i = 0; i < live; i += 1) {
    const key = Keys.run(`liverun${String(i).padStart(13, '0')}`);
    await p.redis.set(key, JSON.stringify({ i }));
    await p.redis.zAdd(Keys.expiryIndex(), { member: key, score: NOW + DAY_MS + i });
    fresh.push(key);
  }
  return { old, fresh };
};

const present = async (p: TestPlatform, keys: string[]): Promise<number> =>
  (await p.redis.mGet(keys)).filter((value) => value !== undefined).length;

describe('A50 cleanup (P12)', () => {
  it('deletes expired indexed records in bounded batches and keeps live ones', async () => {
    const p = createTestPlatform(NOW);
    const { old, fresh } = await seed(p, 7, 3);
    const result = await runCleanup(p, { batchSize: 3 });
    assert.equal(result.status, 'complete');
    assert.equal(result.cursor.deleted, 7);
    assert.equal(await present(p, old), 0);
    assert.equal(await present(p, fresh), 3);
    assert.deepEqual((await p.redis.zRange(Keys.expiryIndex(), 0, -1)).map(({ member }) => member), fresh);
  });

  it('a run that dies halfway resumes from its saved progress with the same cutoff', async () => {
    const p = createTestPlatform(NOW);
    const { old, fresh } = await seed(p, 10, 2);
    // The sixth delete dies mid-batch, as a timed-out worker would.
    const watch = p.redis.watch;
    let deletes = 0;
    p.redis.watch = async (...keys: string[]) => {
      const tx = await watch(...keys);
      const queuedDel = tx.del;
      tx.del = async (...dels: string[]) => {
        deletes += 1;
        if (deletes === 6) throw new Error('worker timed out');
        return queuedDel(...dels);
      };
      return tx;
    };
    await assert.rejects(runCleanup(p, { batchSize: 4 }), /worker timed out/);
    p.redis.watch = watch;

    const halfway = await readCleanupCursor(p);
    assert.equal(halfway?.completedAt, null);
    assert.equal(halfway?.cutoff, NOW);
    assert.equal(halfway?.deleted, 5);
    assert.equal(await present(p, old), 5);
    assert.equal(await present(p, fresh), 2);

    // Restart later: new keys that expire after the original cutoff wait for the next pass.
    p.clock.advance(3_600_000);
    const lateKey = Keys.run('expiredlater000000000');
    await p.redis.set(lateKey, '{}');
    await p.redis.zAdd(Keys.expiryIndex(), { member: lateKey, score: NOW + 60_000 });
    const resumed = await runCleanup(p, { batchSize: 4 });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.status, 'complete');
    assert.equal(resumed.cursor.cutoff, NOW);
    assert.equal(resumed.cursor.deleted, 10);
    assert.equal(await present(p, old), 0);
    assert.equal(await present(p, fresh), 2);
    assert.equal(await present(p, [lateKey]), 1);

    // The next pass takes a new cutoff.
    const next = await runCleanup(p);
    assert.equal(next.resumed, false);
    assert.equal(next.cursor.cutoff, NOW + 3_600_000);
    assert.equal(await present(p, [lateKey]), 0);
    assert.equal(await present(p, fresh), 2);
  });

  it('a run that stops on its budget is partial and the next run finishes it', async () => {
    const p = createTestPlatform(NOW);
    const { old } = await seed(p, 9, 0);
    const first = await runCleanup(p, { batchSize: 4, maxBatches: 1 });
    assert.equal(first.status, 'partial');
    assert.equal(await present(p, old), 5);
    const second = await runCleanup(p, { batchSize: 4, maxBatches: 1 });
    assert.equal(second.status, 'partial');
    assert.equal(second.resumed, true);
    const third = await runCleanup(p, { batchSize: 4, maxBatches: 1 });
    assert.equal(third.status, 'complete');
    assert.equal(await present(p, old), 0);
  });

  it('never deletes a key re-indexed with a later deadline or an installation record', async () => {
    const p = createTestPlatform(NOW);
    const { old } = await seed(p, 2, 0);
    const [reused] = old;
    assert.ok(reused);
    // Rewritten and re-indexed (as a reused key would be) after the pass took its batch.
    const watch = p.redis.watch;
    p.redis.watch = async (...keys: string[]) => {
      if (keys[0] === reused) {
        await p.redis.set(reused, 'live again');
        await p.redis.zAdd(Keys.expiryIndex(), { member: reused, score: NOW + DAY_MS });
      }
      return watch(...keys);
    };
    await p.redis.set(Keys.settings(), '{"schemaVersion":1}');
    await p.redis.zAdd(Keys.expiryIndex(), { member: Keys.settings(), score: 1 });
    await p.redis.zAdd(Keys.expiryIndex(), { member: 'foreign:key', score: 1 });

    const result = await runCleanup(p);
    assert.equal(result.status, 'complete');
    assert.equal(await p.redis.get(reused), 'live again');
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), reused), NOW + DAY_MS);
    assert.equal(await p.redis.get(Keys.settings()), '{"schemaVersion":1}');
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), Keys.settings()), undefined);
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), 'foreign:key'), undefined);
  });

  it('removes a published day only after its retention and prunes the day indexes', async () => {
    const p = await setup(at(LAUNCH, 12), [LAUNCH, addDays(LAUNCH, 1)]);
    const { postId } = await ensureDailyPublished(p, { dayKey: LAUNCH, actor: CRON });
    const close = dayWindow(LAUNCH).closesAt;

    p.clock.set(close + Retention.publishMs - 1);
    await runCleanup(p);
    assert.notEqual(await p.redis.get(Keys.publish(LAUNCH)), undefined);
    assert.equal(await p.redis.hGet(Keys.dayChallenge(), LAUNCH), `bb-${LAUNCH}`);

    p.clock.set(close + Retention.publishMs);
    const result = await runCleanup(p);
    assert.equal(result.status, 'complete');
    for (const key of [Keys.publish(LAUNCH), Keys.post(postId ?? ''), Keys.challenge(`bb-${LAUNCH}`)]) {
      assert.equal(await p.redis.zScore(Keys.expiryIndex(), key), undefined, key);
    }
    assert.equal(await p.redis.hGet(Keys.dayChallenge(), LAUNCH), undefined);
    assert.equal(await p.redis.hGet(Keys.queue(), LAUNCH), undefined);
    // The next day's queue entry is younger and stays.
    assert.notEqual(await p.redis.hGet(Keys.queue(), addDays(LAUNCH, 1)), undefined);
    assert.ok(result.cursor.pruned >= 2);
  });
});
