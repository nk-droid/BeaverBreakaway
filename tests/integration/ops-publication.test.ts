import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_RECONCILE_ATTEMPTS,
  PUBLICATION_LEASE_MS,
  RECONCILE_RETRY_DELAY_MS,
  RECONCILE_SCAN_LIMIT,
  RECONCILE_TASK,
  adoptPost,
  ensureDailyPublished,
  reconcile,
  retryCreate,
} from '../../src/server/services/publication.ts';
import { postDataFor } from '../../src/shared/contracts/manifest.ts';
import { Keys, Retention, type AuditRecord } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import {
  CRON,
  LAUNCH,
  MOD,
  WATCHDOG,
  addAppPost,
  at,
  countListings,
  holdCreates,
  manifestFor,
  matchingPost,
  queueContent,
  readChallenge,
  readContent,
  readPost,
  readPublication,
  setup,
} from './ops-helpers.ts';

const DAY = LAUNCH;
const NOON = at(DAY, 12);

const audits = async (p: Awaited<ReturnType<typeof setup>>): Promise<AuditRecord[]> => {
  const ids = await p.redis.zRange(Keys.auditIndex(), 0, -1);
  const raws = await p.redis.mGet(ids.map(({ member }) => Keys.audit(member)));
  return raws.filter((raw): raw is string => raw !== undefined).map((raw) => JSON.parse(raw) as AuditRecord);
};

describe('A50 publication: confirmed create (P02)', () => {
  it('creates one post, freezes the exact manifest and records the canonical association', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = manifestFor(DAY);

    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });

    assert.equal(result.status, 'published');
    assert.equal(result.created, true);
    assert.equal(p.reddit.createCalls, 1);
    const [post] = p.reddit.posts;
    assert.ok(post);
    assert.equal(result.postId, post.postId);
    assert.equal(post.title, 'Beaver Breakaway — Daily #001: The Shortcut');
    assert.deepEqual(post.postData, postDataFor(manifest));
    assert.match(post.body, /^Beaver Breakaway — Daily #001: The Shortcut\n/);
    assert.match(post.body, /Reddit app or on reddit\.com/);

    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'PUBLISHED');
    assert.equal(record?.postId, post.postId);
    assert.equal(record?.challengeId, manifest.challengeId);
    assert.equal(record?.contentHash, manifest.contentHash);
    assert.equal(record?.owner, null);
    assert.equal(record?.leaseExpiresAt, null);
    assert.deepEqual(record?.duplicates, []);

    assert.deepEqual(await readPost(p, post.postId), {
      postId: post.postId,
      dayKey: DAY,
      challengeId: manifest.challengeId,
      contentHash: manifest.contentHash,
      rulesVersion: manifest.rulesVersion,
      canonical: true,
      removedAt: null,
    });
    const challenge = await readChallenge(p, manifest.challengeId);
    assert.deepEqual(challenge?.manifest, manifest);
    assert.equal(challenge?.voided, null);
    assert.equal(await p.redis.hGet(Keys.dayChallenge(), DAY), manifest.challengeId);
    assert.equal((await readContent(p, manifest.contentHash))?.state, 'FROZEN');
  });

  it('sets absolute retention from the day close and indexes every record for cleanup', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = manifestFor(DAY);
    const { postId } = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    const close = dayWindow(DAY).closesAt;
    const expected: [string, number][] = [
      [Keys.publish(DAY), close + Retention.publishMs],
      [Keys.post(postId ?? ''), close + Retention.postAfterCloseMs],
      [Keys.challenge(manifest.challengeId), close + Retention.challengeAfterCloseMs],
      [Keys.content(manifest.contentHash), close + Retention.contentMs],
    ];
    for (const [key, expiry] of expected) {
      assert.equal(p.redis.controls.ttlOf(key), expiry, key);
      assert.equal(await p.redis.zScore(Keys.expiryIndex(), key), expiry, key);
    }
    // A later ensure at a later time never extends retention.
    p.clock.advance(3 * 3_600_000);
    await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(p.redis.controls.ttlOf(Keys.publish(DAY)), close + Retention.publishMs);
  });

  it('returns the recorded post on every later ensure without another Reddit write', async () => {
    const p = await setup(NOON, [DAY]);
    const first = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    for (const actor of [CRON, WATCHDOG, MOD]) {
      const again = await ensureDailyPublished(p, { dayKey: DAY, actor });
      assert.equal(again.status, 'existing');
      assert.equal(again.postId, first.postId);
      assert.equal(again.created, false);
    }
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 publication: concurrent ensure (P01)', () => {
  it('cron, watchdog and moderator racing produce one owner and one post', async () => {
    const p = await setup(NOON, [DAY]);
    const results = await Promise.all([
      ensureDailyPublished(p, { dayKey: DAY, actor: CRON }),
      ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG }),
      ensureDailyPublished(p, { dayKey: DAY, actor: MOD }),
    ]);
    assert.equal(p.reddit.createCalls, 1);
    assert.equal(p.reddit.posts.length, 1);
    assert.equal(results.filter((r) => r.status === 'published').length, 1);
    // The losers observed the live claim; none waited on Reddit or wrote.
    for (const r of results.filter((r) => r.status !== 'published')) {
      assert.equal(r.status, 'busy');
      assert.equal(r.created, false);
    }
    assert.equal((await readPublication(p, DAY))?.state, 'PUBLISHED');
  });

  it('a dozen concurrent ensures still create exactly one post', async () => {
    const p = await setup(NOON, [DAY]);
    const actors = [CRON, WATCHDOG, MOD];
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => ensureDailyPublished(p, { dayKey: DAY, actor: actors[i % 3] ?? CRON }))
    );
    assert.equal(p.reddit.createCalls, 1);
    assert.equal(results.filter((r) => r.created).length, 1);
  });

  it('a second caller during a live claim returns busy instead of waiting on Reddit', async () => {
    const p = await setup(NOON, [DAY]);
    const hold = holdCreates(p);
    const first = ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await hold.started;
    assert.equal((await readPublication(p, DAY))?.state, 'POSTING');
    const second = await ensureDailyPublished(p, { dayKey: DAY, actor: MOD });
    assert.equal(second.status, 'busy');
    hold.release();
    assert.equal((await first).status, 'published');
    assert.equal(hold.calls(), 1);
  });
});

describe('A50 publication: gate and validation (P03, P11)', () => {
  it('P03 validation failures before the create make no external write and freeze nothing', async () => {
    const tomorrow = addDays(DAY, 1);
    const cases: { name: string; detail: string; arrange: (p: Awaited<ReturnType<typeof setup>>) => Promise<void> }[] = [
      {
        name: 'manifest for another day',
        detail: 'MANIFEST_DAY_MISMATCH',
        arrange: async (p) => void (await queueContent(p, manifestFor(tomorrow), { day: DAY })),
      },
      {
        name: 'edited after approval',
        detail: 'MANIFEST_INVALID',
        arrange: async (p) => {
          const edited = { ...manifestFor(DAY), title: 'Edited after approval' };
          await queueContent(p, edited);
        },
      },
      {
        name: 'record stored under another hash',
        detail: 'CONTENT_HASH_MISMATCH',
        arrange: async (p) => {
          const manifest = manifestFor(DAY);
          await queueContent(p, manifest, { hash: 'f'.repeat(64) });
          const raw = await p.redis.get(Keys.content('f'.repeat(64)));
          await p.redis.set(Keys.content('f'.repeat(64)), (raw ?? '').replace('"contentHash":"ffff', '"contentHash":"fffe'));
        },
      },
      {
        name: 'daily number does not match the launch day',
        detail: 'DAILY_NUMBER_MISMATCH',
        arrange: async (p) => void (await queueContent(p, manifestFor(DAY, { dailyNumber: 7 }))),
      },
      {
        name: 'failed validation report',
        detail: 'VALIDATION_REPORT_NOT_OK',
        arrange: async (p) => {
          const manifest = manifestFor(DAY);
          await queueContent(p, manifest, {
            report: { contentHash: manifest.contentHash, ok: false, issues: [], routes: [], generatedAt: '2026-12-01T00:00:00.000Z' },
          });
        },
      },
    ];
    for (const testCase of cases) {
      const p = await setup(NOON, []);
      await testCase.arrange(p);
      const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
      assert.equal(result.status, 'invalid-content', testCase.name);
      assert.equal(result.detail, testCase.detail, testCase.name);
      assert.equal(p.reddit.createCalls, 0, testCase.name);
      assert.equal(await p.redis.hGet(Keys.dayChallenge(), DAY), undefined, testCase.name);
      const record = await readPublication(p, DAY);
      assert.equal(record?.state, 'READY', testCase.name);
      assert.equal(record?.error, testCase.detail, testCase.name);
    }
  });

  it('P03 a fixed queue entry publishes on the next ensure', async () => {
    const p = await setup(NOON, []);
    await queueContent(p, manifestFor(DAY, { dailyNumber: 9 }));
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'invalid-content');
    await queueContent(p, manifestFor(DAY));
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'published');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('P11 an empty queue publishes nothing and fabricates no challenge', async () => {
    const p = await setup(NOON, []);
    // Yesterday's frozen map exists but is never recycled as today's.
    await queueContent(p, manifestFor(addDays(DAY, -1), { dailyNumber: 1 }));
    for (const actor of [CRON, WATCHDOG, MOD]) {
      const result = await ensureDailyPublished(p, { dayKey: DAY, actor });
      assert.equal(result.status, 'no-content');
      assert.equal(result.detail, 'NO_APPROVED_CONTENT');
    }
    assert.equal(p.reddit.createCalls, 0);
    assert.equal(await readPublication(p, DAY), null);
    assert.deepEqual(await p.redis.hGetAll(Keys.dayChallenge()), {});
  });

  it('P11 a queue entry whose approval was cleared counts as no approved content', async () => {
    for (const state of ['DRAFT', 'VALIDATED'] as const) {
      const p = await setup(NOON, []);
      await queueContent(p, manifestFor(DAY), { state });
      const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
      assert.equal(result.status, 'no-content');
      assert.equal(result.detail, 'CONTENT_NOT_APPROVED');
      assert.equal(p.reddit.createCalls, 0);
    }
  });

  it('scheduled actors respect the publishing switch; a moderator may create today explicitly', async () => {
    const p = await setup(NOON, [DAY], { publishingEnabled: false });
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).detail, 'PUBLISHING_DISABLED');
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG })).status, 'disabled');
    assert.equal(p.reddit.createCalls, 0);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: MOD })).status, 'published');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('scheduled actors need a launch day and never post before it', async () => {
    const unset = await setup(NOON, [DAY], { launchDay: null });
    assert.equal((await ensureDailyPublished(unset, { dayKey: DAY, actor: CRON })).detail, 'LAUNCH_DAY_UNSET');
    const early = await setup(NOON, [DAY], { launchDay: addDays(DAY, 1) });
    assert.equal((await ensureDailyPublished(early, { dayKey: DAY, actor: CRON })).detail, 'BEFORE_LAUNCH_DAY');
    const missing = await setup(NOON, [DAY]);
    await missing.redis.del(Keys.settings());
    assert.equal((await ensureDailyPublished(missing, { dayKey: DAY, actor: CRON })).detail, 'SETTINGS_MISSING');
    for (const p of [unset, early, missing]) assert.equal(p.reddit.createCalls, 0);
  });

  it('a definite failure leaves the day retryable and creates nothing twice', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('failed');
    const failed = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(failed.status, 'retryable');
    assert.match(failed.detail ?? '', /^CREATE_FAILED/);
    assert.equal((await readPublication(p, DAY))?.state, 'READY');
    assert.equal(p.reddit.posts.length, 0);
    const retried = await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(retried.status, 'published');
    assert.equal(p.reddit.posts.length, 1);
  });

  it('a definite non-retryable failure is FAILED and only a moderator restarts it', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.submitDailyPost = async () => ({ kind: 'failed', retryable: false, message: 'subreddit restricted' });
    const failed = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(failed.status, 'failed');
    assert.equal((await readPublication(p, DAY))?.state, 'FAILED');
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG })).status, 'failed');
    let created = 0;
    p.reddit.submitDailyPost = async () => ({ kind: 'created', postId: `t3_mod${(created += 1)}` });
    assert.equal(created, 0);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: MOD })).status, 'published');
    assert.equal(created, 1);
  });

  it('a stale claim that never reached Reddit is reclaimed after its lease', async () => {
    const p = await setup(NOON, [DAY]);
    const stale = {
      dayKey: DAY,
      challengeId: manifestFor(DAY).challengeId,
      contentHash: manifestFor(DAY).contentHash,
      state: 'CLAIMED',
      attemptId: 'old-attempt',
      owner: 'old-owner',
      leaseExpiresAt: NOON + 1000,
      lastTransitionAt: NOON,
      postId: null,
      duplicates: [],
      reconcileAttempts: 0,
      error: null,
    };
    await p.redis.set(Keys.publish(DAY), JSON.stringify(stale));
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'busy');
    p.clock.advance(1000);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'published');
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 publication: uncertain outcomes (P04, P05, P06)', () => {
  it('P04 a lost response becomes RECONCILE_REQUIRED with no immediate second create', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(result.status, 'reconcile-required');
    assert.equal(result.created, true);
    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'RECONCILE_REQUIRED');
    assert.match(record?.error ?? '', /^CREATE_UNKNOWN/);
    assert.equal(record?.owner, null);
    assert.equal(p.reddit.createCalls, 1);
    assert.deepEqual(p.scheduler.jobs, [{ task: RECONCILE_TASK, atMs: NOON + RECONCILE_RETRY_DELAY_MS }]);

    // The next ensure reconciles read-only and adopts the post the lost response created.
    p.clock.advance(RECONCILE_RETRY_DELAY_MS);
    const next = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(next.status, 'adopted');
    assert.equal(next.postId, p.reddit.posts[0]?.postId);
    assert.equal(p.reddit.createCalls, 1);
    assert.equal((await readPost(p, next.postId ?? ''))?.canonical, true);
  });

  it('P04 an unknown outcome that created nothing is never retried automatically', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('unknown');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    for (let i = 0; i < MAX_RECONCILE_ATTEMPTS + 3; i += 1) {
      p.clock.advance(5 * 60_000);
      const result = await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
      assert.equal(result.status, 'reconcile-required');
    }
    assert.equal(p.reddit.createCalls, 1);
    assert.equal(p.reddit.posts.length, 0);
    assert.match((await readPublication(p, DAY))?.error ?? '', /^MODERATOR_REQUIRED/);
  });

  it('P05 a create that returns an ID then fails to record is adopted by read-only reconciliation', async () => {
    const p = await setup(NOON, [DAY]);
    const original = p.reddit.submitDailyPost;
    p.reddit.submitDailyPost = async (input) => {
      const outcome = await original(input);
      p.redis.controls.failNextExec('before-apply');
      return outcome;
    };
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(result.status, 'reconcile-required');
    assert.equal(result.detail, 'RECORD_FAILED_AFTER_CREATE');
    assert.equal(result.created, true);
    assert.equal((await readPublication(p, DAY))?.state, 'RECONCILE_REQUIRED');
    assert.ok(p.log.entries.some((e) => e.action === 'publication.record-after-create' && e.error?.includes('post=t3_fake1')));

    const adopted = await reconcile(p, DAY);
    assert.equal(adopted.status, 'adopted');
    assert.equal(adopted.postId, 't3_fake1');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('P05 with Redis down after the create, the expired POSTING lease leads to adoption, not a repost', async () => {
    const p = await setup(NOON, [DAY]);
    const original = p.reddit.submitDailyPost;
    p.reddit.submitDailyPost = async (input) => {
      const outcome = await original(input);
      p.redis.controls.failNext(1_000, 'redis down');
      return outcome;
    };
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(result.status, 'reconcile-required');
    p.redis.controls.failNext(0);
    assert.equal((await readPublication(p, DAY))?.state, 'POSTING');

    // Within the lease nobody touches it; after it, the watchdog reconciles.
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG })).status, 'busy');
    p.clock.advance(PUBLICATION_LEASE_MS);
    const recovered = await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(recovered.status, 'adopted');
    assert.equal(recovered.postId, 't3_fake1');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('P06 a lease that expires during an in-flight create leads the new owner to reconcile, not repost', async () => {
    const p = await setup(NOON, [DAY]);
    const hold = holdCreates(p);
    const first = ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await hold.started;

    p.clock.advance(PUBLICATION_LEASE_MS);
    const second = await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(second.status, 'reconcile-required');
    assert.equal(hold.calls(), 1);
    const uncertain = await readPublication(p, DAY);
    assert.equal(uncertain?.state, 'RECONCILE_REQUIRED');
    assert.equal(uncertain?.reconcileAttempts, 1);

    // The original create finally returns: its post is adopted, not discarded.
    hold.release();
    const late = await first;
    assert.equal(late.status, 'adopted');
    assert.equal(late.created, true);
    assert.equal(late.postId, 't3_fake1');
    assert.equal((await readPublication(p, DAY))?.state, 'PUBLISHED');
    assert.equal(p.reddit.posts.length, 1);
  });

  it('a stale owner whose create returns after a moderator adoption records a duplicate, never a new canonical', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = manifestFor(DAY);
    const hold = holdCreates(p);
    const first = ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await hold.started;
    p.clock.advance(PUBLICATION_LEASE_MS);
    addAppPost(p, matchingPost(manifest, 't3_manual', NOON + 10));
    const adopted = await adoptPost(p, { dayKey: DAY, postId: 't3_manual', actor: MOD });
    assert.equal(adopted.status, 'adopted');

    hold.release();
    const late = await first;
    assert.equal(late.status, 'existing');
    const record = await readPublication(p, DAY);
    assert.equal(record?.postId, 't3_manual');
    assert.deepEqual(record?.duplicates, ['t3_fake1']);
    assert.match(record?.error ?? '', /^DUPLICATE_POSTS/);
    assert.equal((await readPost(p, 't3_fake1'))?.canonical, false);
  });
});

describe('A50 publication: reconciliation (P07, P08)', () => {
  it('P07 two matching posts: deterministic canonical, duplicate warning, nothing deleted', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = manifestFor(DAY);
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    // A second matching post that is older than the lost one.
    addAppPost(p, matchingPost(manifest, 't3_older', NOON - 5_000));

    const result = await reconcile(p, DAY);
    assert.equal(result.status, 'adopted');
    assert.equal(result.postId, 't3_older');
    assert.deepEqual(result.duplicates, ['t3_fake1']);
    assert.match(result.detail ?? '', /^DUPLICATE_POSTS: 1/);
    assert.equal((await readPost(p, 't3_older'))?.canonical, true);
    assert.equal((await readPost(p, 't3_fake1'))?.canonical, false);
    assert.equal(p.reddit.posts.filter((post) => post.removed).length, 0);
    assert.equal(p.reddit.posts.length, 2);
    assert.ok(p.log.entries.some((e) => e.action === 'publication.duplicates' && e.status === 'warn'));
  });

  it('P07 the canonical choice does not depend on listing order; ties break on post ID', async () => {
    for (const order of [['t3_b', 't3_a'], ['t3_a', 't3_b']]) {
      const p = await setup(NOON, [DAY]);
      const manifest = manifestFor(DAY);
      p.reddit.behaviors.push('unknown');
      await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
      for (const id of order) p.reddit.posts.push({ ...matchingPost(manifest, id, NOON), body: '' });
      const result = await reconcile(p, DAY);
      assert.equal(result.postId, 't3_a');
      assert.deepEqual(result.duplicates, ['t3_b']);
    }
  });

  it('P07 a removed match never becomes canonical over a live one', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = manifestFor(DAY);
    p.reddit.behaviors.push('unknown');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    addAppPost(p, { ...matchingPost(manifest, 't3_first', NOON - 9_000), removed: true });
    addAppPost(p, matchingPost(manifest, 't3_second', NOON - 1_000));
    const result = await reconcile(p, DAY);
    assert.equal(result.postId, 't3_second');
    assert.equal((await readPost(p, 't3_first'))?.removedAt, NOON);
  });

  it('P08 a post hidden from the bounded listing keeps the day uncertain until a moderator decides', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    const listings = countListings(p);
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    for (let i = 1; i <= MAX_RECONCILE_ATTEMPTS; i += 1) {
      p.clock.advance(5 * 60_000);
      const result = await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
      assert.equal(result.status, 'reconcile-required');
      assert.equal((await readPublication(p, DAY))?.reconcileAttempts, i);
    }
    assert.equal(listings(), MAX_RECONCILE_ATTEMPTS);
    assert.match((await readPublication(p, DAY))?.error ?? '', /^MODERATOR_REQUIRED/);

    // Scheduled actors stop scanning; nothing is ever recreated.
    p.clock.advance(5 * 60_000);
    await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(listings(), MAX_RECONCILE_ATTEMPTS);
    assert.equal(p.reddit.createCalls, 1);

    // Once visible, a moderator's reconcile adopts it.
    p.reddit.hiddenNewest = 0;
    const adopted = await reconcile(p, DAY, MOD);
    assert.equal(adopted.status, 'adopted');
    assert.equal(adopted.postId, 't3_fake1');
  });

  it('P08 a match beyond the newest posts scanned is not taken as proof of nonexistence', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    for (let i = 0; i < RECONCILE_SCAN_LIMIT; i += 1) addAppPost(p, { postId: `t3_other${i}`, createdAtMs: NOON + 1 + i });
    const result = await reconcile(p, DAY);
    assert.equal(result.status, 'reconcile-required');
    assert.match(result.detail ?? '', /^NOT_VISIBLE/);
    assert.equal(p.reddit.createCalls, 1);
  });

  it('only matching removed posts make the day REMOVED instead of recreating', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    p.reddit.remove('t3_fake1');
    const result = await reconcile(p, DAY);
    assert.equal(result.status, 'removed');
    assert.equal((await readPublication(p, DAY))?.state, 'REMOVED');
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'removed');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('reconcile leaves settled and idle records alone', async () => {
    const p = await setup(NOON, [DAY]);
    assert.equal((await reconcile(p, DAY)).detail, 'NOTHING_TO_RECONCILE');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal((await reconcile(p, DAY)).status, 'existing');
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 publication: moderator adopt and retry-create', () => {
  const uncertain = async (): Promise<Awaited<ReturnType<typeof setup>>> => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    return p;
  };

  it('adopt verifies the post exists, is live and carries this day reference', async () => {
    const p = await uncertain();
    const other = manifestFor(addDays(DAY, 1));
    addAppPost(p, matchingPost(other, 't3_wrong', NOON - 10));
    addAppPost(p, { ...matchingPost(manifestFor(DAY), 't3_gone', NOON - 20), removed: true });
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_missing', actor: MOD })).detail, 'POST_NOT_FOUND');
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_wrong', actor: MOD })).detail, 'POST_DOES_NOT_MATCH');
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_gone', actor: MOD })).detail, 'POST_REMOVED');
    assert.equal((await readPublication(p, DAY))?.state, 'RECONCILE_REQUIRED');

    const adopted = await adoptPost(p, { dayKey: DAY, postId: 't3_fake1', actor: MOD });
    assert.equal(adopted.status, 'adopted');
    assert.equal((await readPost(p, 't3_fake1'))?.canonical, true);
    const [audit] = await audits(p);
    assert.equal(audit?.action, 'publication.adopt');
    assert.equal(audit?.actor, MOD.userId);
    assert.equal(audit?.dayKey, DAY);

    addAppPost(p, matchingPost(manifestFor(DAY), 't3_late', NOON + 99));
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_late', actor: MOD })).detail, 'ALREADY_PUBLISHED');
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_fake1', actor: MOD })).status, 'existing');
  });

  it('retry-create from an uncertain day records the possible duplicate, then creates', async () => {
    const p = await uncertain();
    const result = await retryCreate(p, { dayKey: DAY, actor: MOD });
    assert.equal(result.status, 'published');
    assert.match(result.detail ?? '', /^POSSIBLE_DUPLICATE/);
    assert.equal(p.reddit.createCalls, 2);
    const [audit] = await audits(p);
    assert.equal(audit?.action, 'publication.retry-create');
    assert.match(audit?.reason ?? '', /^POSSIBLE_DUPLICATE/);

    // The hidden first post surfacing later never replaces the canonical one automatically.
    p.reddit.hiddenNewest = 0;
    assert.equal((await reconcile(p, DAY)).status, 'existing');
    assert.equal((await readPublication(p, DAY))?.postId, result.postId);
  });

  it('retry-create adopts a match that has become visible instead of creating another', async () => {
    const p = await uncertain();
    p.reddit.hiddenNewest = 0;
    const result = await retryCreate(p, { dayKey: DAY, actor: MOD });
    assert.equal(result.status, 'adopted');
    assert.equal(p.reddit.createCalls, 1);
    assert.deepEqual(await audits(p), []);
  });

  it('a retry that definitely fails restores the uncertain state for the moderator', async () => {
    const p = await uncertain();
    p.reddit.behaviors.push('failed');
    const result = await retryCreate(p, { dayKey: DAY, actor: MOD });
    assert.equal(result.status, 'reconcile-required');
    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'RECONCILE_REQUIRED');
    assert.match(record?.error ?? '', /^RETRY_NOT_CREATED/);
    // Automation still never creates.
    p.clock.advance(5 * 60_000);
    await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG });
    assert.equal(p.reddit.createCalls, 2);
  });

  it('retry-create refuses a published day and any day but today', async () => {
    const p = await setup(NOON, [DAY]);
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal((await retryCreate(p, { dayKey: DAY, actor: MOD })).detail, 'ALREADY_PUBLISHED');
    assert.equal((await retryCreate(p, { dayKey: addDays(DAY, -1), actor: MOD })).status, 'not-today');
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 publication: midnight boundaries', () => {
  const NEXT = addDays(DAY, 1);

  it('publishes a day up to its last millisecond and the next day from its first', async () => {
    const p = await setup(at(DAY, 23, 59, 59, 999), [DAY, NEXT]);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'published');
    assert.equal((await ensureDailyPublished(p, { dayKey: NEXT, actor: CRON })).detail, 'DAY_NOT_OPEN');

    p.clock.set(dayWindow(NEXT).opensAt);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: MOD })).detail, 'DAY_CLOSED');
    const next = await ensureDailyPublished(p, { dayKey: NEXT, actor: CRON });
    assert.equal(next.status, 'published');
    assert.equal(p.reddit.posts[0]?.title, 'Beaver Breakaway — Daily #002: The Shortcut');
    assert.equal(p.reddit.createCalls, 2);
  });

  it('a claim made before midnight cannot create after it', async () => {
    const p = await setup(at(DAY, 23, 59, 59, 990), [DAY]);
    const watch = p.redis.watch;
    p.redis.watch = async (...keys) => {
      const tx = await watch(...keys);
      const exec = tx.exec;
      // The freeze transaction is the only one that watches the queue.
      if (keys.includes(Keys.queue())) {
        tx.exec = async () => {
          const outcome = await exec();
          p.clock.set(dayWindow(DAY).closesAt);
          return outcome;
        };
      }
      return tx;
    };
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(result.status, 'retryable');
    assert.equal(result.detail, 'DAY_CLOSED_BEFORE_CREATE');
    assert.equal(p.reddit.createCalls, 0);
    assert.equal((await readPublication(p, DAY))?.state, 'READY');
  });

  it('daily numbers come from the calendar, so a missed day leaves a gap', async () => {
    const later = addDays(DAY, 2);
    const p = await setup(at(later, 0, 0, 0, 1), [later]);
    await ensureDailyPublished(p, { dayKey: later, actor: CRON });
    assert.equal(p.reddit.posts[0]?.title, 'Beaver Breakaway — Daily #003: The Shortcut');
    assert.equal(at(later) - at(DAY), 2 * DAY_MS);
  });
});

describe('A50 publication: a frozen day without a publication record', () => {
  const freezeOutside = async (p: Awaited<ReturnType<typeof setup>>): Promise<ReturnType<typeof manifestFor>> => {
    const manifest = manifestFor(DAY);
    await p.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify({ manifest, frozenAt: NOON - 1000, voided: null }));
    await p.redis.hSet(Keys.dayChallenge(), { [DAY]: manifest.challengeId });
    return manifest;
  };

  it('adopts an existing matching post instead of creating a second one', async () => {
    const p = await setup(NOON, [DAY]);
    const manifest = await freezeOutside(p);
    addAppPost(p, matchingPost(manifest, 't3_seeded', NOON - 1000));
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: MOD });
    assert.equal(result.status, 'adopted');
    assert.equal(result.postId, 't3_seeded');
    assert.equal(p.reddit.createCalls, 0);
    assert.equal((await readPublication(p, DAY))?.state, 'PUBLISHED');
    assert.equal((await readPost(p, 't3_seeded'))?.canonical, true);
  });

  it('creates the post when nothing matches', async () => {
    const p = await setup(NOON, [DAY]);
    await freezeOutside(p);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'published');
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 publication: reconciliation without listing visibility', () => {
  it('a created post whose record write failed is adopted by its returned ID even if the listing never shows it', async () => {
    const p = await setup(NOON, [DAY]);
    const original = p.reddit.submitDailyPost;
    p.reddit.submitDailyPost = async (input) => {
      const outcome = await original(input);
      p.redis.controls.failNextExec('before-apply');
      return outcome;
    };
    // The live platform did not list a just-created post; here it never does.
    p.reddit.listRecentAppPosts = async () => [];
    const result = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(result.status, 'reconcile-required');
    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'RECONCILE_REQUIRED');
    assert.equal(record?.postId, 't3_fake1');
    const adopted = await reconcile(p, DAY);
    assert.equal(adopted.status, 'adopted');
    assert.equal(adopted.postId, 't3_fake1');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('a create that returns after ownership moved on is adopted without the listing', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.listRecentAppPosts = async () => [];
    const hold = holdCreates(p);
    const first = ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await hold.started;
    p.clock.advance(PUBLICATION_LEASE_MS);
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG })).status, 'reconcile-required');
    hold.release();
    assert.equal((await first).status, 'adopted');
    assert.equal((await readPublication(p, DAY))?.postId, 't3_fake1');
  });

  it('a moderator adopts by post ID without the listing', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    p.reddit.listRecentAppPosts = async () => [];
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal((await reconcile(p, DAY)).status, 'reconcile-required');
    assert.equal((await adoptPost(p, { dayKey: DAY, postId: 't3_fake1', actor: MOD })).status, 'adopted');
  });
});
