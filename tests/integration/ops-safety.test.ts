import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { PostBehavior, TestPlatform } from '../../src/server/platform/fakes.ts';
import { runWatchdog } from '../../src/server/jobs/watchdog.ts';
import { PUBLICATION_LEASE_MS, ensureDailyPublished, reconcile, type Actor } from '../../src/server/services/publication.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { DAY_MS } from '../../src/shared/contracts/time.ts';
import { LAUNCH, MOD, at, readPost, readPublication, setup } from './ops-helpers.ts';

/**
 * Randomized model check of the work order's acceptance line: duplicate
 * jobs cannot blindly create duplicate posts, and an uncertain create is
 * never retried. Any mix of concurrent daily, watchdog and moderator ensures,
 * create outcomes, listing lag, lease expiry and Redis blips must leave at
 * most one post for the day, and a created post is never forgotten.
 */

type Command =
  | { kind: 'ensure'; actors: Actor[] }
  | { kind: 'watchdog' }
  | { kind: 'reconcile' }
  | { kind: 'behavior'; behavior: PostBehavior }
  | { kind: 'advance'; ms: number }
  | { kind: 'lag'; hidden: number }
  | { kind: 'blip'; commands: number };

const actor = fc.constantFrom<Actor>({ kind: 'cron' }, { kind: 'watchdog' }, MOD);
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.array(actor, { minLength: 1, maxLength: 3 }).map((actors) => ({ kind: 'ensure' as const, actors })) },
  { weight: 1, arbitrary: fc.constant({ kind: 'watchdog' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'reconcile' as const }) },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom<PostBehavior>('created', 'failed', 'lost', 'unknown')
      .map((behavior) => ({ kind: 'behavior' as const, behavior })),
  },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom(1_000, PUBLICATION_LEASE_MS, 5 * 60_000, 2 * 3_600_000)
      .map((ms) => ({ kind: 'advance' as const, ms })),
  },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 1 }).map((hidden) => ({ kind: 'lag' as const, hidden })) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 6 }).map((commands) => ({ kind: 'blip' as const, commands })) }
);

const settle = async (work: Promise<unknown>): Promise<void> => {
  try {
    await work;
  } catch {
    // A Redis blip may surface as a thrown job; the invariants must still hold.
  }
};

const run = async (p: TestPlatform, cmd: Command): Promise<void> => {
  const dayKey = LAUNCH;
  switch (cmd.kind) {
    case 'ensure':
      await Promise.all(cmd.actors.map((a) => settle(ensureDailyPublished(p, { dayKey, actor: a }))));
      return;
    case 'watchdog':
      return settle(runWatchdog(p));
    case 'reconcile':
      return settle(reconcile(p, dayKey, MOD));
    case 'behavior':
      p.reddit.behaviors.push(cmd.behavior);
      return;
    case 'advance':
      // Stay inside the day so every ensure targets the same challenge.
      p.clock.set(Math.min(p.clock.now() + cmd.ms, at(dayKey) + DAY_MS - 1));
      return;
    case 'lag':
      p.reddit.hiddenNewest = cmd.hidden;
      return;
    case 'blip':
      p.redis.controls.failNext(cmd.commands, 'redis blip');
      return;
  }
};

const checkInvariants = async (p: TestPlatform): Promise<void> => {
  p.redis.controls.failNext(0);
  const posts = p.reddit.posts.filter((post) => post.postData?.dayKey === LAUNCH);
  assert.ok(posts.length <= 1, `duplicate posts: ${posts.map((post) => post.postId).join(',')}`);
  const record = await readPublication(p, LAUNCH);
  if (posts.length === 1) {
    // A post that exists is never forgotten: the day can no longer be created automatically.
    assert.ok(record, 'post exists but no publication record');
    assert.ok(
      ['POSTING', 'RECONCILE_REQUIRED', 'PUBLISHED', 'REMOVED'].includes(record.state),
      `post exists but the day is ${record.state}`
    );
  }
  if (record?.state === 'PUBLISHED') {
    assert.ok(record.postId);
    assert.ok(posts.some((post) => post.postId === record.postId), 'canonical post does not exist');
    assert.equal((await readPost(p, record.postId))?.canonical, true);
  }
  const canonical = (await p.redis.mGet(posts.map((post) => Keys.post(post.postId))))
    .filter((raw): raw is string => raw !== undefined)
    .filter((raw) => (JSON.parse(raw) as { canonical: boolean }).canonical);
  assert.ok(canonical.length <= 1);
};

describe('A50 publication safety (randomized)', () => {
  it('no interleaving of ensures, outcomes, lag, lease expiry and Redis blips creates a second post', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 30 }), async (commands) => {
        const p = await setup(at(LAUNCH, 0, 0, 30), [LAUNCH]);
        for (const cmd of commands) {
          await run(p, cmd);
          await checkInvariants(p);
        }
        // However it ended, enough time and quiet resolution never adds a post.
        p.redis.controls.failNext(0);
        p.reddit.hiddenNewest = 0;
        for (let i = 0; i < 3; i += 1) {
          p.clock.set(Math.min(p.clock.now() + 10 * 60_000, at(LAUNCH) + DAY_MS - 1));
          await settle(runWatchdog(p));
          await settle(ensureDailyPublished(p, { dayKey: LAUNCH, actor: MOD }));
        }
        await checkInvariants(p);
        const record = await readPublication(p, LAUNCH);
        if (p.reddit.posts.length === 1) assert.equal(record?.state, 'PUBLISHED');
      }),
      { numRuns: 150 }
    );
  });
});
