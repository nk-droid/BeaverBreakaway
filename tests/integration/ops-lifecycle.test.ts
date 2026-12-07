import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestPlatform } from '../../src/server/platform/fakes.ts';
import {
  defaultSettings,
  deletedPostFromTrigger,
  initializeInstallation,
  markPostRemoved,
  normalizePostId,
  removedPostFromModAction,
  replaceRemovedPost,
} from '../../src/server/services/lifecycle.ts';
import { ensureDailyPublished, reconcile } from '../../src/server/services/publication.ts';
import { Keys, type AuditRecord } from '../../src/shared/contracts/storage.ts';
import {
  CRON,
  LAUNCH,
  MOD,
  WATCHDOG,
  at,
  manifestFor,
  readChallenge,
  readPost,
  readPublication,
  setup,
} from './ops-helpers.ts';

const DAY = LAUNCH;
const NOON = at(DAY, 12);

describe('A50 lifecycle: install and upgrade (P10)', () => {
  it('first install writes default settings with publishing enabled for today', async () => {
    const p = createTestPlatform(NOON);
    assert.deepEqual(await initializeInstallation(p), { outcome: 'created', schemaVersion: 1 });
    const stored = JSON.parse((await p.redis.get(Keys.settings())) ?? '');
    assert.deepEqual(stored, defaultSettings(NOON));
    assert.equal(stored.publishingEnabled, true);
    assert.equal(stored.launchDay, DAY);
  });

  it('upgrade migrates legacy unconfigured settings while keeping explicit moderator config', async () => {
    const p = createTestPlatform(NOON);
    await p.redis.set(
      Keys.settings(),
      JSON.stringify({ schemaVersion: 1, publishingEnabled: false, launchDay: null, initializedAt: 42 })
    );
    assert.deepEqual(await initializeInstallation(p), { outcome: 'migrated', schemaVersion: 1 });
    assert.deepEqual(JSON.parse((await p.redis.get(Keys.settings())) ?? ''), {
      schemaVersion: 1,
      publishingEnabled: true,
      launchDay: DAY,
      initializedAt: 42,
    });

    // Explicitly paused with a launch day is preserved on upgrade.
    await p.redis.set(
      Keys.settings(),
      JSON.stringify({ schemaVersion: 1, publishingEnabled: false, launchDay: DAY, initializedAt: 42 })
    );
    assert.deepEqual(await initializeInstallation(p), { outcome: 'kept', schemaVersion: 1 });
    assert.equal(JSON.parse((await p.redis.get(Keys.settings())) ?? '').publishingEnabled, false);
  });

  it('repeated install and upgrade triggers preserve settings and every record', async () => {
    const p = await setup(NOON, [DAY], { publishingEnabled: true, launchDay: DAY, initializedAt: 42 });
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await p.redis.zAdd(Keys.leaderboard(DAY), { member: 't2_player', score: 31 });
    const before = new Map<string, string | undefined>();
    const keys = p.redis.controls.keys('bb:v1:');
    for (const key of keys) before.set(key, JSON.stringify(await dump(p, key)));

    p.clock.advance(3_600_000);
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await initializeInstallation(p)).outcome, 'kept');
    }
    assert.deepEqual(p.redis.controls.keys('bb:v1:'), keys);
    for (const key of keys) assert.equal(JSON.stringify(await dump(p, key)), before.get(key), key);
    // Publishing stays on and the published day stays published.
    assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: WATCHDOG })).status, 'existing');
  });

  it('concurrent first-install triggers initialize once', async () => {
    const p = createTestPlatform(NOON);
    const outcomes = await Promise.all([initializeInstallation(p), initializeInstallation(p), initializeInstallation(p)]);
    assert.equal(outcomes.filter((o) => o.outcome === 'created').length, 1);
    assert.equal(outcomes.filter((o) => o.outcome === 'kept').length, 2);
  });

  it('an unknown or unreadable settings record is left untouched', async () => {
    for (const [raw, outcome] of [
      [JSON.stringify({ schemaVersion: 2, publishingEnabled: true, launchDay: DAY, futureField: 'x' }), 'unsupported'],
      [JSON.stringify({ schemaVersion: 1, publishingEnabled: 'yes' }), 'unreadable'],
      ['not json', 'unreadable'],
    ] as const) {
      const p = createTestPlatform(NOON);
      await p.redis.set(Keys.settings(), raw);
      assert.equal((await initializeInstallation(p)).outcome, outcome);
      assert.equal(await p.redis.get(Keys.settings()), raw);
      // Unreadable settings never enable automatic posting.
      assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor: CRON })).status, 'disabled');
    }
  });

  it('only a known older version is migrated, keeping its values', async () => {
    const p = createTestPlatform(NOON);
    const old = { schemaVersion: 0, enabled: true, launch: DAY, createdAt: 7 };
    await p.redis.set(Keys.settings(), JSON.stringify(old));
    const migrations = {
      0: (value: Record<string, unknown>) => ({
        schemaVersion: 1 as const,
        publishingEnabled: value.enabled === true,
        launchDay: typeof value.launch === 'string' ? value.launch : null,
        initializedAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
      }),
    };
    assert.deepEqual(await initializeInstallation(p, migrations), { outcome: 'migrated', schemaVersion: 1 });
    assert.deepEqual(JSON.parse((await p.redis.get(Keys.settings())) ?? ''), {
      schemaVersion: 1,
      publishingEnabled: true,
      launchDay: DAY,
      initializedAt: 7,
    });
    assert.equal((await initializeInstallation(p, migrations)).outcome, 'kept');

    const unknown = createTestPlatform(NOON);
    await unknown.redis.set(Keys.settings(), JSON.stringify({ ...old, schemaVersion: 5 }));
    assert.equal((await initializeInstallation(unknown, migrations)).outcome, 'unsupported');
  });
});

const dump = async (p: Awaited<ReturnType<typeof setup>>, key: string): Promise<unknown> => {
  try {
    return await p.redis.get(key);
  } catch {
    try {
      return await p.redis.hGetAll(key);
    } catch {
      return p.redis.zRange(key, 0, -1);
    }
  }
};

describe('A50 lifecycle: post removal (P09)', () => {
  const published = async (): Promise<{ p: Awaited<ReturnType<typeof setup>>; postId: string }> => {
    const p = await setup(NOON, [DAY]);
    const { postId } = await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.ok(postId);
    return { p, postId };
  };

  it('a deleted canonical post marks the day REMOVED and stops automatic recreation', async () => {
    const { p, postId } = await published();
    p.clock.advance(60_000);
    const removed = await markPostRemoved(p, { postId, source: 'post-delete' });
    assert.deepEqual(removed, { status: 'marked', postId, dayKey: DAY, canonical: true, publicationState: 'REMOVED' });
    assert.equal((await readPost(p, postId))?.removedAt, NOON + 60_000);
    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'REMOVED');
    assert.equal(record?.postId, postId);
    assert.equal(record?.error, 'POST_REMOVED: post-delete');

    for (const actor of [CRON, WATCHDOG, MOD]) {
      assert.equal((await ensureDailyPublished(p, { dayKey: DAY, actor })).status, 'removed');
    }
    assert.equal((await reconcile(p, DAY)).status, 'removed');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('repeated and out-of-order removal events are tolerated', async () => {
    const { p, postId } = await published();
    assert.equal((await markPostRemoved(p, { postId, source: 'mod-action' })).status, 'marked');
    p.clock.advance(1000);
    assert.equal((await markPostRemoved(p, { postId, source: 'post-delete' })).status, 'already');
    assert.equal((await markPostRemoved(p, { postId: postId.slice(3), source: 'mod-action' })).status, 'already');
    assert.equal((await readPost(p, postId))?.removedAt, NOON);
    assert.equal((await markPostRemoved(p, { postId: 't3_unrelated', source: 'post-delete' })).status, 'not-ours');
  });

  it('removing a duplicate post leaves the canonical day published', async () => {
    const p = await setup(NOON, [DAY]);
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    p.reddit.posts.push({
      postId: 't3_dup',
      createdAtMs: NOON + 5,
      title: 'dup',
      postData: (p.reddit.posts[0]?.postData ?? null),
      removed: false,
      body: '',
    });
    await reconcile(p, DAY);
    assert.equal((await markPostRemoved(p, { postId: 't3_dup', source: 'mod-action' })).canonical, false);
    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'PUBLISHED');
    assert.equal(record?.postId, 't3_fake1');
    assert.notEqual((await readPost(p, 't3_dup'))?.removedAt, null);
  });

  it('a moderator-authorized replacement reuses the frozen challenge and leaves a recovery record', async () => {
    const { p, postId } = await published();
    const challengeBefore = await readChallenge(p, manifestFor(DAY).challengeId);
    await markPostRemoved(p, { postId, source: 'mod-action' });
    p.clock.advance(10 * 60_000);

    const replaced = await replaceRemovedPost(p, { dayKey: DAY, actor: MOD });
    assert.equal(replaced.status, 'published');
    assert.match(replaced.detail ?? '', new RegExp(`^REPLACEMENT: canonical post ${postId} was removed`));
    assert.notEqual(replaced.postId, postId);
    assert.deepEqual(p.reddit.posts[0]?.postData, p.reddit.posts[1]?.postData);
    assert.deepEqual(await readChallenge(p, manifestFor(DAY).challengeId), challengeBefore);

    const record = await readPublication(p, DAY);
    assert.equal(record?.state, 'PUBLISHED');
    assert.equal(record?.postId, replaced.postId);
    assert.deepEqual(record?.duplicates, [postId]);
    const old = await readPost(p, postId);
    assert.equal(old?.canonical, false);
    assert.equal(old?.removedAt, NOON);
    assert.equal((await readPost(p, replaced.postId ?? ''))?.canonical, true);

    const auditIds = (await p.redis.zRange(Keys.auditIndex(), 0, -1)).map(({ member }) => member);
    const audits = (await p.redis.mGet(auditIds.map((id) => Keys.audit(id)))).map((raw) => JSON.parse(raw ?? '{}') as AuditRecord);
    assert.deepEqual(audits.map((a) => a.action), ['publication.removed', 'publication.retry-create']);
    assert.equal(audits[1]?.actor, MOD.userId);
  });

  it('replacement is refused unless the day is REMOVED', async () => {
    const { p } = await published();
    assert.equal((await replaceRemovedPost(p, { dayKey: DAY, actor: MOD })).detail, 'NOT_REMOVED');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('parses removal triggers and ignores other mod actions', () => {
    assert.equal(normalizePostId('abc123'), 't3_abc123');
    assert.equal(normalizePostId('t3_abc123'), 't3_abc123');
    assert.equal(normalizePostId('t1_comment'), null);
    assert.equal(normalizePostId(7), null);
    assert.equal(deletedPostFromTrigger({ postId: 't3_x1', source: 2, reason: 1 }), 't3_x1');
    assert.equal(removedPostFromModAction({ action: 'removelink', targetPost: { id: 't3_x1' } }), 't3_x1');
    assert.equal(removedPostFromModAction({ action: 'spamlink', targetPost: { id: 'x2' } }), 't3_x2');
    assert.equal(removedPostFromModAction({ action: 'approvelink', targetPost: { id: 't3_x1' } }), null);
    assert.equal(removedPostFromModAction({ action: 'removecomment', targetComment: { id: 't1_c' } }), null);
    assert.equal(removedPostFromModAction(null), null);
  });
});
