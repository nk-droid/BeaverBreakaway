import { Hono } from 'hono';
import type { TaskResponse } from '@devvit/web/server';
import { context, reddit, redis, scheduler } from '@devvit/web/server';
import type { UiResponse } from '@devvit/web/shared';
import { isoOf } from '../../shared/contracts/time.ts';
import { Keys } from '../../shared/contracts/storage.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { classifyExec } from '../platform/devvit.ts';

/**
 * M0 platform probe (A00). Runs only in the configured test subreddit and
 * records what the real platform does, for docs/PLATFORM_VERIFICATION.md:
 * Redis commands, NX/expiry replies, a committed and a conflicting
 * transaction, sorted sets, trusted context, app user, moderator lookup,
 * custom post creation and read-back, listings, and scheduler timing
 * (one-off runJob and a runtime cron aimed at a specific UTC minute).
 * Every line is logged with the prefix [bb-probe] for `devvit logs`.
 */

/** The only subreddit where the probe may write posts. Matches devvit.json dev.subreddit. */
export const TEST_SUBREDDIT = 'beaver_breakaway_dev';

type Check = { name: string; ok: boolean; detail: string };

const log = (event: string, detail: unknown): void => {
  console.log(`[bb-probe] ${event} ${JSON.stringify(detail)}`);
};

const step = async (checks: Check[], name: string, fn: () => Promise<string>): Promise<void> => {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail });
    log(name, { ok: true, detail });
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error);
    checks.push({ name, ok: false, detail });
    log(name, { ok: false, detail });
  }
};

const show = (value: unknown): string => JSON.stringify(value === undefined ? '(undefined)' : value);

export const runPlatformProbe = async (deps: Deps, reason: string, createPost: boolean): Promise<Check[]> => {
  const checks: Check[] = [];
  const now = Date.now();
  const k = (suffix: string): string => `bb:v1:probe:${suffix}`;
  log('start', { reason, at: isoOf(now), subreddit: context.subredditName, appVersion: context.appVersion });

  await step(checks, 'context', async () =>
    show({
      subredditName: context.subredditName,
      userId: context.userId ?? null,
      username: context.username ?? null,
      postId: context.postId ?? null,
      appName: context.appName,
      appVersion: context.appVersion,
    })
  );

  await step(checks, 'redis.basic', async () => {
    await redis.set(k('a'), '1');
    const nxOnExisting = await redis.set(k('a'), '2', { nx: true });
    const nxOnMissing = await redis.set(k('fresh'), '3', { nx: true });
    const missing = await redis.get(k('missing'));
    const mget = await redis.mGet([k('a'), k('missing')]);
    const incr = await redis.incrBy(k('n'), 0);
    return show({ nxOnExisting, nxOnMissing, missing, mget, incrByZero: incr, afterNx: await redis.get(k('a')) });
  });

  await step(checks, 'redis.expiry', async () => {
    await redis.set(k('ttl'), 'x', { expiration: new Date(now + 3_600_000) });
    const expireTime = await redis.expireTime(k('ttl'));
    await redis.hSet(k('h'), { f: '1' });
    await redis.expire(k('h'), 120);
    const hashExpire = await redis.expireTime(k('h'));
    return show({ setExpirationSec: expireTime, expectedSec: Math.floor((now + 3_600_000) / 1000), hashExpireSec: hashExpire });
  });

  await step(checks, 'redis.hash', async () => {
    await redis.del(k('hh'));
    const zero = await redis.hIncrBy(k('hh'), 'score:0', 0);
    const one = await redis.hIncrBy(k('hh'), 'score:5', 1);
    const minus = await redis.hIncrBy(k('hh'), 'score:5', -1);
    return show({ zero, one, minus, all: await redis.hGetAll(k('hh')), missingField: await redis.hGet(k('hh'), 'nope') });
  });

  await step(checks, 'redis.zset', async () => {
    await redis.del(k('z'));
    await redis.zAdd(k('z'), { member: 'a', score: 27 }, { member: 'b', score: 27 }, { member: 'c', score: 24 }, { member: 'z0', score: 0 });
    const desc = await redis.zRange(k('z'), 0, -1, { by: 'rank', reverse: true });
    const byScore = await redis.zRange(k('z'), 20, 30, { by: 'score', limit: { offset: 0, count: 10 } });
    return show({
      desc,
      byScore,
      zScoreZero: await redis.zScore(k('z'), 'z0'),
      zScoreMissing: await redis.zScore(k('z'), 'nobody'),
      zRankLowest: await redis.zRank(k('z'), 'z0'),
      zCard: await redis.zCard(k('z')),
    });
  });

  await step(checks, 'redis.tx.commit', async () => {
    await redis.set(k('tx'), '0');
    const tx = await redis.watch(k('tx'));
    await tx.multi();
    await tx.incrBy(k('tx'), 5);
    await tx.hSet(k('txh'), { a: '1' });
    const raw = (await tx.exec()) as unknown;
    return show({ raw, classified: classifyExec(raw, 2), value: await redis.get(k('tx')) });
  });

  await step(checks, 'redis.tx.conflict', async () => {
    await redis.set(k('race'), 'before');
    const tx = await redis.watch(k('race'));
    await redis.set(k('race'), 'changed-outside');
    await tx.multi();
    await tx.set(k('race'), 'from-tx');
    let raw: unknown;
    let threw: string | null = null;
    try {
      raw = await tx.exec();
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    const value = await redis.get(k('race'));
    return show({
      raw: raw ?? null,
      threw,
      valueAfter: value,
      conflictDetected: value === 'changed-outside',
      adapterClassification: threw ? 'conflict-or-error' : classifyExec(raw, 1),
    });
  });

  await step(checks, 'redis.tx.discard', async () => {
    const tx = await redis.watch(k('d'));
    await tx.multi();
    await tx.set(k('d'), 'never');
    await tx.discard();
    return show({ afterDiscard: await redis.get(k('d')) });
  });

  await step(checks, 'reddit.appUser', async () => {
    const user = await reddit.getAppUser();
    return show({ id: user?.id ?? null, username: user?.username ?? null });
  });

  await step(checks, 'reddit.moderators', async () => {
    const mods = await reddit.getModerators({ subredditName: context.subredditName }).all();
    const caller = context.userId ? await deps.reddit.isModerator(context.userId) : null;
    return show({ count: mods.length, sample: mods.slice(0, 3).map((m) => m.username), callerIsModerator: caller });
  });

  if (createPost) {
    await step(checks, 'reddit.submitCustomPost', async () => {
      const started = Date.now();
      const post = await reddit.submitCustomPost({
        subredditName: context.subredditName,
        title: `Beaver Breakaway platform probe ${isoOf(started)}`,
        entry: 'default',
        postData: { kind: 'probe', at: isoOf(started) },
        textFallback: { text: 'Beaver Breakaway platform probe post (test subreddit only).' },
      });
      await redis.set(Keys.probe() + ':post', post.id);
      const back = await reddit.getPostById(post.id);
      const data = await back.getPostData();
      const listed = await deps.reddit.listRecentAppPosts(10);
      return show({
        postId: post.id,
        ms: Date.now() - started,
        url: post.permalink,
        postDataRoundTrip: data,
        removed: back.removed,
        listedByAppAuthor: listed.some((p) => p.postId === post.id),
      });
    });
  }

  await step(checks, 'scheduler', async () => {
    const at = new Date(Date.now() + 60_000);
    const once = await scheduler.runJob({ name: 'platform-probe-tick', runAt: at, data: { kind: 'once', expectedAt: at.toISOString() } });
    // Aim a cron at a specific UTC minute ~3 minutes ahead. If the platform
    // reads cron in UTC it fires at that UTC minute; any other zone misses it.
    const target = new Date(Date.now() + 180_000);
    const cron = `${target.getUTCMinutes()} ${target.getUTCHours()} * * *`;
    const cronJob = await scheduler.runJob({ name: 'platform-probe-tick', cron, data: { kind: 'cron', cron, expectedUtc: target.toISOString().slice(11, 16) } });
    await redis.set(Keys.probe() + ':cronJob', cronJob);
    return show({ onceJobId: once, onceExpected: at.toISOString(), cron, cronJobId: cronJob });
  });

  const report = { reason, at: isoOf(now), subreddit: context.subredditName, checks };
  await redis.set(Keys.probe(), JSON.stringify(report));
  log('done', { passed: checks.filter((c) => c.ok).length, total: checks.length });
  return checks;
};

export const createProbeRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  /** Scheduled tick: records the actual firing time, then cancels a cron probe. */
  app.post('/internal/scheduler/platform-probe-tick', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { data?: Record<string, string> };
    const firedAt = new Date().toISOString();
    log('scheduler.fired', { firedAt, data: body.data ?? null });
    await redis.hSet(Keys.probe() + ':fired', { [`${body.data?.kind ?? 'unknown'}@${firedAt}`]: JSON.stringify(body.data ?? {}) });
    if (body.data?.kind === 'cron') {
      const jobId = await redis.get(Keys.probe() + ':cronJob');
      if (jobId) await scheduler.cancelJob(jobId).catch(() => undefined);
    }
    return c.json<TaskResponse>({}, 200);
  });

  /** Moderator menu: run the probe now (test subreddit only) and show the report. */
  app.post('/internal/menu/platform-check', async (c) => {
    const { userId } = deps.context();
    if (!userId || !(await deps.reddit.isModerator(userId))) {
      return c.json<UiResponse>({ showToast: 'Moderators only' }, 200);
    }
    if (context.subredditName !== TEST_SUBREDDIT) {
      return c.json<UiResponse>({ showToast: `The platform check runs only in r/${TEST_SUBREDDIT}` }, 200);
    }
    const checks = await runPlatformProbe(deps, 'menu', true);
    const fired = await redis.hGetAll(Keys.probe() + ':fired');
    const text = [
      ...checks.map((ch) => `${ch.ok ? 'PASS' : 'FAIL'} ${ch.name}: ${ch.detail}`),
      `scheduler firings so far: ${JSON.stringify(fired ?? {})}`,
    ].join('\n');
    return c.json<UiResponse>(
      {
        showForm: {
          name: 'probeReport',
          form: {
            title: 'Beaver Breakaway platform check',
            acceptLabel: 'Close',
            fields: [{ type: 'paragraph', name: 'report', label: 'Results', defaultValue: text.slice(0, 9000), lineHeight: 20 }],
          },
        },
      },
      200
    );
  });

  app.post('/internal/form/probe-report', (c) => c.json<UiResponse>({}, 200));

  // --- M0 placeholders. A50 replaces these lifecycle and job endpoints at
  // integration and keeps the probe call for the test subreddit. ---

  const initSettings = async (): Promise<void> => {
    const settings = {
      schemaVersion: 1,
      publishingEnabled: false,
      launchDay: null,
      initializedAt: Date.now(),
    };
    // Idempotent: never overwrites existing settings on reinstall or upgrade.
    await redis.set(Keys.settings(), JSON.stringify(settings), { nx: true });
  };

  const lifecycle = async (kind: 'install' | 'upgrade'): Promise<void> => {
    await initSettings();
    if (context.subredditName === TEST_SUBREDDIT) {
      const hasPost = Boolean(await redis.get(Keys.probe() + ':post'));
      await runPlatformProbe(deps, kind, !hasPost);
    }
  };

  app.post('/internal/triggers/install', async (c) => {
    await lifecycle('install').catch((error) => log('install.error', String(error)));
    return c.json({ status: 'success' }, 200);
  });
  app.post('/internal/triggers/upgrade', async (c) => {
    await lifecycle('upgrade').catch((error) => log('upgrade.error', String(error)));
    return c.json({ status: 'success' }, 200);
  });

  for (const task of ['publish-daily', 'watchdog', 'cleanup'] as const) {
    app.post(`/internal/scheduler/${task}`, async (c) => {
      const firedAt = new Date().toISOString();
      log(`cron.${task}`, { firedAt });
      await redis.hSet(Keys.health(), { [`m0:${task}`]: JSON.stringify({ at: Date.now(), ok: true, detail: `placeholder fired ${firedAt}` }) });
      return c.json<TaskResponse>({}, 200);
    });
  }

  /** The caller's own trusted context, so the client can show logged-in vs logged-out behaviour. */
  app.get('/api/spike/whoami', async (c) => {
    const ctx = deps.context();
    return c.json({
      serverNow: isoOf(Date.now()),
      subredditName: ctx.subredditName ?? null,
      postId: ctx.postId ?? null,
      postData: context.postData ?? null,
      signedIn: Boolean(ctx.userId),
      username: ctx.username ?? null,
      hasLoid: Boolean(context.loid),
      isModerator: ctx.userId ? await deps.reddit.isModerator(ctx.userId) : false,
      appVersion: context.appVersion,
    });
  });

  return app;
};
