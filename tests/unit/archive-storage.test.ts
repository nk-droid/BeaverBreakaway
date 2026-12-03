import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { createMemoryLog } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import { readChallengeMetadata, readPublishedPostId } from '../../src/server/storage/challenges.ts';

const DAY = '2026-12-10';
const ID = 'bb-2026-12-10';
const HASH = 'a'.repeat(64);

const setup = () => ({ redis: createMemoryRedis(() => 0), log: createMemoryLog() });

const post = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    postId: 't3_a',
    dayKey: DAY,
    challengeId: ID,
    contentHash: HASH,
    rulesVersion: 'bb-rules-1',
    canonical: true,
    removedAt: null,
    ...overrides,
  });

describe('readPublishedPostId', () => {
  it('returns the post only for a published record whose post is canonical, live and bound to the challenge', async () => {
    const deps = setup();
    assert.equal(await readPublishedPostId(deps, DAY, ID), null);
    await deps.redis.set(Keys.publish(DAY), JSON.stringify({ state: 'PUBLISHED', postId: 't3_a' }));
    assert.equal(await readPublishedPostId(deps, DAY, ID), null, 'no post record yet');
    await deps.redis.set(Keys.post('t3_a'), post());
    assert.equal(await readPublishedPostId(deps, DAY, ID), 't3_a');
    assert.equal(await readPublishedPostId(deps, DAY, 'bb-other'), null);
    for (const overrides of [{ canonical: false }, { removedAt: 1 }, { dayKey: '2026-12-09' }]) {
      await deps.redis.set(Keys.post('t3_a'), post(overrides));
      assert.equal(await readPublishedPostId(deps, DAY, ID), null, JSON.stringify(overrides));
    }
  });

  it('ignores unpublished, malformed and corrupt publication records', async () => {
    const deps = setup();
    await deps.redis.set(Keys.post('t3_a'), post());
    for (const record of [{ state: 'POSTING', postId: 't3_a' }, { state: 'PUBLISHED', postId: 7 }, { state: 'PUBLISHED' }, []]) {
      await deps.redis.set(Keys.publish(DAY), JSON.stringify(record));
      assert.equal(await readPublishedPostId(deps, DAY, ID), null, JSON.stringify(record));
    }
    await deps.redis.set(Keys.publish(DAY), '{oops');
    assert.equal(await readPublishedPostId(deps, DAY, ID), null);
    assert.ok(deps.log.entries.some((e) => e.error === 'corrupt publication: not JSON'));
  });
});

describe('readChallengeMetadata', () => {
  it('reads display fields within the schema limits and nothing else', async () => {
    const deps = setup();
    assert.deepEqual(await readChallengeMetadata(deps, ID), { title: null, description: null, dailyNumber: null, voided: false });
    await deps.redis.set(
      Keys.challenge(ID),
      JSON.stringify({ manifest: { title: 'Fork', description: 'Pick a bank', dailyNumber: 4, rulesVersion: 'bb-rules-0' }, voided: { reason: 'r' } })
    );
    assert.deepEqual(await readChallengeMetadata(deps, ID), { title: 'Fork', description: 'Pick a bank', dailyNumber: 4, voided: true });
    await deps.redis.set(
      Keys.challenge(ID),
      JSON.stringify({ manifest: { title: 'x'.repeat(61), description: 42, dailyNumber: 0 }, voided: null })
    );
    assert.deepEqual(await readChallengeMetadata(deps, ID), { title: null, description: null, dailyNumber: null, voided: false });
    await deps.redis.set(Keys.challenge(ID), 'not json');
    assert.deepEqual(await readChallengeMetadata(deps, ID), { title: null, description: null, dailyNumber: null, voided: false });
  });
});
