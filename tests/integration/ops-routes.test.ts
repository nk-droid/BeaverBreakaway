import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app.ts';
import { NO_APPROVED_TODAY, NO_APP_POST, createJobRoutes } from '../../src/server/jobs/routes.ts';
import { markPostRemoved } from '../../src/server/services/lifecycle.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { RECONCILE_TASK, ensureDailyPublished } from '../../src/server/services/publication.ts';
import type { Deps } from '../../src/shared/contracts/platform.ts';
import { Keys, type HealthEntry } from '../../src/shared/contracts/storage.ts';
import { addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { CRON, LAUNCH, MOD_ID, addAppPost, at, holdCreates, readPost, readPublication, setup } from './ops-helpers.ts';

const DAY = LAUNCH;
const NEXT = addDays(DAY, 1);

const post = (app: Hono, path: string, body: unknown = {}): Promise<Response> =>
  Promise.resolve(
    app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  );

const health = async (p: TestPlatform): Promise<Record<string, HealthEntry>> =>
  Object.fromEntries(
    Object.entries(await p.redis.hGetAll(Keys.health())).map(([job, raw]) => [job, JSON.parse(raw) as HealthEntry])
  );

/** The full app as production mounts it, outside the probe's test subreddit. */
const fullApp = (p: TestPlatform): Hono => {
  p.as({ subredditName: 'some_community' });
  return createApp(p);
};

type ProbeCall = { reason: string; createPost: boolean };
const withProbe = (p: TestPlatform): { app: Hono; calls: ProbeCall[] } => {
  const calls: ProbeCall[] = [];
  const app = createJobRoutes(p, {
    probe: async (_deps: Deps, reason: string, createPost: boolean) => void calls.push({ reason, createPost }),
  });
  return { app, calls };
};

describe('A50 routes: scheduler tasks', () => {
  it('the daily task publishes the server-derived UTC day and records health', async () => {
    const p = await setup(at(DAY, 0, 0, 0, 40), [DAY]);
    const app = fullApp(p);
    const response = await post(app, '/internal/scheduler/publish-daily', { name: 'publish-daily', data: {} });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    assert.equal(p.reddit.createCalls, 1);
    const h = await health(p);
    assert.equal(h['publish-daily']?.ok, true);
    assert.match(h['publish-daily']?.detail ?? '', new RegExp(`^${DAY} published state=PUBLISHED post=t3_fake1`));
    assert.ok(p.log.entries.some((e) => e.action === 'job.publish-daily' && e.status === 'ok'));
  });

  it('a cron firing early before midnight finds the old day published and creates nothing', async () => {
    const p = await setup(at(DAY, 12), [DAY, NEXT]);
    const app = fullApp(p);
    await post(app, '/internal/scheduler/publish-daily');
    p.clock.set(dayWindow(NEXT).opensAt - 50);
    await post(app, '/internal/scheduler/publish-daily');
    assert.equal(p.reddit.createCalls, 1);
    assert.match((await health(p))['publish-daily']?.detail ?? '', new RegExp(`^${DAY} existing`));
    p.clock.set(dayWindow(NEXT).opensAt);
    await post(app, '/internal/scheduler/publish-daily');
    assert.equal(p.reddit.createCalls, 2);
    assert.equal(p.reddit.posts[0]?.postData?.dayKey, NEXT);
  });

  it('with no templates, an empty queue is reported as unhealthy, not as a post', async () => {
    const p = await setup(at(DAY, 0, 1), []);
    p.as({ subredditName: 'some_community' });
    await post(createJobRoutes(p, { templates: [] }), '/internal/scheduler/publish-daily');
    const entry = (await health(p))['publish-daily'];
    assert.equal(entry?.ok, false);
    assert.match(entry?.detail ?? '', /no-content \(NO_APPROVED_CONTENT\)/);
    assert.equal(p.reddit.createCalls, 0);
  });

  it('auto-prepares and publishes from bundled templates when the queue is empty', async () => {
    const p = await setup(at(DAY, 0, 1), []);
    await post(fullApp(p), '/internal/scheduler/publish-daily');
    const entry = (await health(p))['publish-daily'];
    assert.equal(entry?.ok, true);
    assert.match(entry?.detail ?? '', new RegExp(`^${DAY} published state=PUBLISHED`));
    assert.equal(p.reddit.createCalls, 1);
  });

  it('a storage outage is recorded and still answers 200 so the platform does not replay it', async () => {
    const p = await setup(at(DAY, 0, 1), [DAY]);
    const app = fullApp(p);
    p.redis.controls.failNext(1);
    const response = await post(app, '/internal/scheduler/publish-daily');
    assert.equal(response.status, 200);
    const entry = (await health(p))['publish-daily'];
    assert.equal(entry?.ok, false);
    assert.match(entry?.detail ?? '', /STORAGE_UNAVAILABLE/);
    assert.equal(p.reddit.createCalls, 0);
  });

  it('the watchdog route records watchdog, publication, queue and finalize health', async () => {
    const p = await setup(at(DAY, 0, 5), [DAY]);
    const response = await post(fullApp(p), '/internal/scheduler/watchdog', { name: 'watchdog', data: {} });
    assert.equal(response.status, 200);
    const h = await health(p);
    for (const job of ['watchdog', 'publication', 'queue', 'finalize']) assert.ok(h[job], job);
    assert.equal(h.publication?.ok, true);
    // Only today is queued: the queue signal warns; the job itself ran fine.
    assert.equal(h.queue?.ok, false);
    assert.equal(h.watchdog?.ok, true);
    assert.match(h.watchdog?.detail ?? '', new RegExp(`^${DAY} published .*; queue=0$`));
  });

  it('the follow-up reconcile task adopts a lost post for the day in its data', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    assert.equal(p.scheduler.jobs[0]?.task, RECONCILE_TASK);
    const app = fullApp(p);
    await post(app, '/internal/scheduler/publication-reconcile', { name: RECONCILE_TASK, data: { dayKey: DAY } });
    assert.equal((await readPublication(p, DAY))?.state, 'PUBLISHED');
    assert.equal((await health(p))['publication-reconcile']?.ok, true);
    await post(app, '/internal/scheduler/publication-reconcile', { name: RECONCILE_TASK, data: { dayKey: 'nope' } });
    assert.equal((await health(p))['publication-reconcile']?.ok, false);
    assert.equal(p.reddit.createCalls, 1);
  });

  it('the cleanup task reports its progress', async () => {
    const p = await setup(at(DAY, 2, 17), []);
    await p.redis.set(Keys.run('expiredrun000000000001'), '{}');
    await p.redis.zAdd(Keys.expiryIndex(), { member: Keys.run('expiredrun000000000001'), score: 1 });
    await post(fullApp(p), '/internal/scheduler/cleanup');
    assert.match((await health(p)).cleanup?.detail ?? '', /^complete: processed=1 deleted=1/);
  });
});

describe('A50 routes: lifecycle triggers', () => {
  it('install enables settings, runs the M0 probe only in the test subreddit, and publishes today once', async () => {
    const p = createTestPlatform(at(DAY, 9));
    const { app, calls } = withProbe(p);
    const response = await post(app, '/internal/triggers/install', { type: 'AppInstall' });
    assert.equal(response.status, 200);
    const settings = JSON.parse((await p.redis.get(Keys.settings())) ?? '{}') as { publishingEnabled: boolean; launchDay: string | null };
    assert.equal(settings.publishingEnabled, true);
    assert.equal(settings.launchDay, DAY);
    assert.deepEqual(calls, [{ reason: 'install', createPost: true }]);
    assert.equal((await health(p)).install?.detail, 'settings created (schema 1)');
    assert.equal(p.reddit.createCalls, 1);

    await p.redis.set(Keys.probe() + ':post', 't3_probe');
    await post(app, '/internal/triggers/upgrade', { type: 'AppUpgrade' });
    assert.deepEqual(calls[1], { reason: 'upgrade', createPost: false });
    assert.equal((await health(p)).upgrade?.detail, 'settings kept (schema 1)');
    assert.equal(p.reddit.createCalls, 1);

    p.as({ subredditName: 'some_community' });
    await post(app, '/internal/triggers/upgrade', { type: 'AppUpgrade' });
    assert.equal(calls.length, 2);
    assert.equal(p.reddit.createCalls, 1);
  });

  it('a probe failure never breaks initialization', async () => {
    const p = createTestPlatform(at(DAY, 9));
    const app = createJobRoutes(p, {
      probe: async () => {
        throw new Error('probe exploded');
      },
    });
    assert.equal((await post(app, '/internal/triggers/install')).status, 200);
    assert.notEqual(await p.redis.get(Keys.settings()), undefined);
    assert.ok(p.log.entries.some((e) => e.action === 'probe.install' && e.status === 'error'));
  });

  it('post-delete and mod-action triggers mark the canonical post removed (P09)', async () => {
    for (const [path, body] of [
      ['/internal/triggers/post-delete', { type: 'PostDelete', postId: 't3_fake1', source: 3, reason: 0 }],
      ['/internal/triggers/mod-action', { type: 'ModAction', action: 'removelink', targetPost: { id: 't3_fake1' } }],
    ] as const) {
      const p = await setup(at(DAY, 9), [DAY]);
      await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
      const app = fullApp(p);
      assert.equal((await post(app, path, body)).status, 200);
      assert.equal((await readPublication(p, DAY))?.state, 'REMOVED');
      assert.notEqual((await readPost(p, 't3_fake1'))?.removedAt, null);
      await post(app, '/internal/scheduler/watchdog');
      assert.equal(p.reddit.createCalls, 1);
    }
  });

  it('unrelated deletions and other mod actions are ignored without health noise', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    const app = fullApp(p);
    await post(app, '/internal/triggers/post-delete', { postId: 't3_someoneelse' });
    await post(app, '/internal/triggers/mod-action', { action: 'approvelink', targetPost: { id: 't3_fake1' } });
    await post(app, '/internal/triggers/mod-action', { action: 'removecomment', targetComment: { id: 't1_x' } });
    await post(app, '/internal/triggers/mod-action', 'not json at all');
    assert.equal((await readPublication(p, DAY))?.state, 'PUBLISHED');
    const h = await health(p);
    assert.equal(h['post-delete'], undefined);
    assert.equal(h['mod-action'], undefined);
  });
});

describe('A50 routes: moderator create-today menu', () => {
  it('refuses anyone the platform does not confirm as a moderator', async () => {
    const p = await setup(at(DAY, 9), [DAY], { publishingEnabled: false });
    const app = fullApp(p);
    for (const ctx of [{ userId: undefined }, { userId: 't2_player' }]) {
      p.as(ctx);
      const response = await post(app, '/internal/menu/post-daily', { isModerator: true, userId: MOD_ID });
      assert.deepEqual(await response.json(), { showToast: 'Moderators only' });
    }
    assert.equal(p.reddit.createCalls, 0);
  });

  it("a moderator posts today's daily even while automatic posting is off, once", async () => {
    const p = await setup(at(DAY, 9), [DAY], { publishingEnabled: false });
    const app = fullApp(p);
    p.as({ userId: MOD_ID });
    const first = (await (await post(app, '/internal/menu/post-daily')).json()) as { showToast: string };
    assert.equal(first.showToast, "Posted today's Beaver Breakaway daily.");
    const second = (await (await post(app, '/internal/menu/post-daily')).json()) as { showToast: string };
    assert.equal(second.showToast, "Today's daily is already posted.");
    assert.equal(p.reddit.createCalls, 1);
    assert.equal((await health(p))['menu-post-daily']?.ok, true);
  });

  it('a moderator cannot turn an uncertain day into a second post from the menu', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    p.as({ userId: MOD_ID });
    const toast = (await (await post(fullApp(p), '/internal/menu/post-daily')).json()) as { showToast: string };
    assert.match(toast.showToast, /uncertain outcome/);
    assert.equal(p.reddit.createCalls, 1);
  });
});

describe('A50 observability', () => {
  it('logs and health never contain owner tokens or user identities', async () => {
    const p = await setup(at(DAY, 9), [DAY], { publishingEnabled: false });
    const hold = holdCreates(p);
    p.as({ userId: MOD_ID });
    const app = fullApp(p);
    const pending = post(app, '/internal/menu/post-daily');
    await hold.started;
    const owner = (await readPublication(p, DAY))?.owner;
    assert.ok(owner);
    hold.release();
    await pending;
    await post(app, '/internal/scheduler/watchdog');
    const text = JSON.stringify(p.log.entries) + JSON.stringify(await p.redis.hGetAll(Keys.health()));
    assert.equal(text.includes(owner), false);
    assert.equal(text.includes(MOD_ID), false);
    // Every publication event names its day and attempt, not who asked.
    const ensure = p.log.entries.find((e) => e.action.startsWith('publication.ensure.moderator'));
    assert.equal(ensure?.dayKey, DAY);
    assert.ok(ensure?.publicationId);
    assert.equal(typeof ensure?.durationMs, 'number');
  });
});

describe('A70 routes: moderator tools menu', () => {
  it('refuses anyone the platform does not confirm as a moderator', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    const app = fullApp(p);
    for (const userId of [undefined, 't2_player']) {
      p.as({ userId });
      assert.deepEqual(await (await post(app, '/internal/menu/mod-tools', { isModerator: true })).json(), { showToast: 'Moderators only' });
    }
  });

  it("opens today's live canonical post first", async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    const app = fullApp(p);
    p.as({ userId: MOD_ID });
    addAppPost(p, { postId: 't3_probe', createdAtMs: at(DAY, 8), title: 'probe' });
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    addAppPost(p, { postId: 't3_newer', createdAtMs: at(DAY, 10), title: 'newer' });
    assert.deepEqual(await (await post(app, '/internal/menu/mod-tools')).json(), {
      navigateTo: 'https://www.reddit.com/r/some_community/comments/fake1/',
    });
  });

  it('without a live daily it opens the newest live app post, such as the platform check post', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    const app = fullApp(p);
    p.as({ userId: MOD_ID });
    addAppPost(p, { postId: 't3_probe', createdAtMs: at(DAY, 8), title: 'Beaver Breakaway platform probe' });
    addAppPost(p, { postId: 't3_gone', createdAtMs: at(DAY, 8, 30), title: 'removed', removed: true });
    assert.deepEqual(await (await post(app, '/internal/menu/mod-tools')).json(), {
      navigateTo: 'https://www.reddit.com/r/some_community/comments/probe/',
    });
  });

  it('finds the platform check post directly when the listing does not show it yet', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    const app = fullApp(p);
    p.as({ userId: MOD_ID });
    addAppPost(p, { postId: 't3_probe', createdAtMs: at(DAY, 8), title: 'probe' });
    await p.redis.set(Keys.probe() + ':post', 't3_probe');
    p.reddit.listRecentAppPosts = async () => [];
    assert.deepEqual(await (await post(app, '/internal/menu/mod-tools')).json(), {
      navigateTo: 'https://www.reddit.com/r/some_community/comments/probe/',
    });
  });

  it('explains when the subreddit has no live app post at all', async () => {
    const p = await setup(at(DAY, 9), [DAY]);
    const app = fullApp(p);
    p.as({ userId: MOD_ID });
    assert.deepEqual(await (await post(app, '/internal/menu/mod-tools')).json(), { showToast: NO_APP_POST });
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    await markPostRemoved(p, { postId: 't3_fake1', source: 'mod-action' });
    p.reddit.remove('t3_fake1');
    assert.deepEqual(await (await post(app, '/internal/menu/mod-tools')).json(), { showToast: NO_APP_POST });
    assert.equal(p.reddit.createCalls, 1);
  });

  it('"Post today\'s daily" points to the tools when today has no approved challenge and no templates', async () => {
    const p = await setup(at(DAY, 9), [], { publishingEnabled: false });
    p.as({ subredditName: 'some_community', userId: MOD_ID });
    const app = createJobRoutes(p, { templates: [] });
    const toast = (await (await post(app, '/internal/menu/post-daily')).json()) as { showToast: string };
    assert.equal(toast.showToast, NO_APPROVED_TODAY);
    assert.equal(NO_APPROVED_TODAY, 'No approved challenge for today. Open Moderator tools to prepare and approve one.');
    assert.equal(p.reddit.createCalls, 0);
  });

  it('"Post today\'s daily" auto-prepares from bundled templates when the queue is empty', async () => {
    const p = await setup(at(DAY, 9), [], { publishingEnabled: false });
    p.as({ userId: MOD_ID });
    const toast = (await (await post(fullApp(p), '/internal/menu/post-daily')).json()) as { showToast: string };
    assert.equal(toast.showToast, "Posted today's Beaver Breakaway daily.");
    assert.equal(p.reddit.createCalls, 1);
  });
});
