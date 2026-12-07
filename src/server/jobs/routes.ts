import type { Context } from 'hono';
import { Hono } from 'hono';
import type { TaskResponse } from '@devvit/web/server';
import type { UiResponse } from '@devvit/web/shared';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys } from '../../shared/contracts/storage.ts';
import { dayKeyOf, isDayKey, type DayKey } from '../../shared/contracts/time.ts';
import { BUNDLED_TEMPLATES } from '../content/bundledTemplates.ts';
import { ensureAutoApprovedDay } from '../services/autoContent.ts';
import { runCleanup } from '../services/cleanup.ts';
import {
  deletedPostFromTrigger,
  initializeInstallation,
  markPostRemoved,
  removedPostFromModAction,
  type RemovalSource,
} from '../services/lifecycle.ts';
import { ensureDailyPublished, loadPublication, publishingSettings, reconcile, type PublishResult } from '../services/publication.ts';
import { readPost } from '../storage/index.ts';
import { TEST_SUBREDDIT, runPlatformProbe } from '../spike/probe.ts';
import { describePublication, publicationOk, recordHealth, type HealthJob } from './health.ts';
import { WATCHDOG_ACTOR, runWatchdog } from './watchdog.ts';

/**
 * Owner: A50. Scheduler tasks, lifecycle triggers and the moderator
 * create-today menu action. Every handler derives the UTC day from the
 * server clock, records a health entry and one structured log event (no
 * tokens or identities), and answers 200 so the platform does not replay a
 * job whose effects are already recorded. /internal/* is reachable only by
 * the platform; the menu handler still checks moderator status itself.
 *
 * Mounted before the M0 probe routes (src/server/app.ts), so these handlers
 * take precedence over the probe's lifecycle and scheduler placeholders.
 */

export type JobRouteOptions = {
  /** The M0 platform probe; injected by tests. */
  probe?: (deps: Deps, reason: string, createPost: boolean) => Promise<unknown>;
  /** Bundled challenge templates; injected by tests. */
  templates?: readonly unknown[];
};

type JobOutcome = { ok: boolean; detail: string };

const errorText = (error: unknown): string =>
  (error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error').slice(0, 200);

const readJsonBody = async (c: Context): Promise<unknown> => {
  try {
    return (await c.req.json()) as unknown;
  } catch {
    return null;
  }
};

/** Moderator-facing text for the create-today action. */
export const toastFor = (result: PublishResult): string => {
  switch (result.status) {
    case 'published':
      return "Posted today's Beaver Breakaway daily.";
    case 'existing':
      return "Today's daily is already posted.";
    case 'adopted':
      return "Found today's existing post and recorded it. No new post was created.";
    case 'busy':
      return 'Another publication attempt is in progress. Check again in a minute.';
    case 'no-content':
      return NO_APPROVED_TODAY;
    case 'invalid-content':
      return `Today's challenge failed its pre-publication checks (${result.detail ?? 'invalid'}). Nothing was posted.`;
    case 'reconcile-required':
      return 'The last post attempt has an uncertain outcome. Checking Reddit instead of posting again; adopt or retry from the moderator panel.';
    case 'removed':
      return "Today's post was removed. A replacement must be authorized from the moderator panel.";
    case 'retryable':
    case 'failed':
      return `Reddit did not create the post (${result.detail ?? 'failed'}). Nothing was posted.`;
    case 'not-today':
    case 'disabled':
    case 'superseded':
    case 'refused':
      return `Nothing was posted (${result.detail ?? result.status}).`;
  }
};

export const createJobRoutes = (deps: Deps, options: JobRouteOptions = {}): Hono => {
  const app = new Hono();
  const probe = options.probe ?? runPlatformProbe;
  const templates = options.templates ?? BUNDLED_TEMPLATES;
  const prepareMissing = async (dayKey: DayKey, launchDay: DayKey | null): Promise<void> => {
    await ensureAutoApprovedDay(deps, dayKey, launchDay ?? dayKey, templates);
  };

  /** Runs a job and records its health and log event; never throws. A null outcome records nothing. */
  const runJob = async (name: HealthJob, c: Context, run: (c: Context) => Promise<JobOutcome | null>): Promise<void> => {
    const started = deps.clock.now();
    try {
      const outcome = await run(c);
      if (!outcome) return;
      await recordHealth(deps, name, outcome.ok, outcome.detail);
      deps.log.event({
        action: `job.${name}`,
        status: outcome.ok ? 'ok' : 'warn',
        durationMs: deps.clock.now() - started,
        ...(outcome.ok ? {} : { error: outcome.detail.slice(0, 200) }),
      });
    } catch (error) {
      await recordHealth(deps, name, false, `ERROR ${errorText(error)}`);
      deps.log.event({ action: `job.${name}`, status: 'error', durationMs: deps.clock.now() - started, error: errorText(error) });
    }
  };

  /** A handler that runs a job and always answers 200. */
  const job =
    (name: HealthJob, run: (c: Context) => Promise<JobOutcome | null>) =>
    async (c: Context): Promise<Response> => {
      await runJob(name, c, run);
      return c.json<TaskResponse>({}, 200);
    };

  // ------------------------------------------------------------ scheduler

  app.post(
    '/internal/scheduler/publish-daily',
    job('publish-daily', async () => {
      const result = await ensureDailyPublished(deps, {
        dayKey: dayKeyOf(deps.clock.now()),
        actor: { kind: 'cron' },
        prepareMissing,
      });
      return { ok: publicationOk(result), detail: describePublication(result) };
    })
  );

  app.post(
    '/internal/scheduler/watchdog',
    job('watchdog', async () => {
      const report = await runWatchdog(deps);
      const parts = [
        report.publication ? describePublication(report.publication) : `${report.today} idle`,
        report.yesterday ? `yesterday ${describePublication(report.yesterday)}` : null,
        `queue=${report.queueDepth}`,
      ];
      // The job ran; its signals carry their own entries ('publication', 'queue', 'finalize').
      return { ok: true, detail: parts.filter((part) => part !== null).join('; ') };
    })
  );

  /** One-off follow-up scheduled after an uncertain create (read-only). */
  app.post(
    '/internal/scheduler/publication-reconcile',
    job('publication-reconcile', async (c) => {
      const body = await readJsonBody(c);
      const dayKey = (body as { data?: { dayKey?: unknown } } | null)?.data?.dayKey;
      if (!isDayKey(dayKey)) return { ok: false, detail: 'missing or invalid dayKey' };
      const result = await reconcile(deps, dayKey, WATCHDOG_ACTOR);
      return { ok: publicationOk(result) || result.status === 'removed', detail: describePublication(result) };
    })
  );

  app.post(
    '/internal/scheduler/cleanup',
    job('cleanup', async () => {
      const { status, resumed, cursor } = await runCleanup(deps);
      return {
        ok: true,
        detail: `${status}${resumed ? ' (resumed)' : ''}: processed=${cursor.processed} deleted=${cursor.deleted} kept=${cursor.kept} pruned=${cursor.pruned}`,
      };
    })
  );

  // ------------------------------------------------------------ lifecycle

  const lifecycle = (kind: 'install' | 'upgrade') => async (c: Context): Promise<Response> => {
    await runJob(kind, c, async () => {
      const { outcome, schemaVersion } = await initializeInstallation(deps);
      return {
        ok: outcome === 'created' || outcome === 'kept' || outcome === 'migrated',
        detail: `settings ${outcome} (schema ${schemaVersion ?? 'unknown'})`,
      };
    });
    try {
      const settings = await publishingSettings(deps);
      if (settings.publishingEnabled && settings.launchDay !== null) {
        const result = await ensureDailyPublished(deps, {
          dayKey: dayKeyOf(deps.clock.now()),
          actor: { kind: 'cron' },
          prepareMissing,
        });
        await recordHealth(deps, 'publication', publicationOk(result), describePublication(result));
      }
    } catch (error) {
      deps.log.event({ action: `lifecycle.publish.${kind}`, status: 'error', error: errorText(error) });
    }
    // M0 probe, test subreddit only, exactly as the placeholder ran it.
    if (deps.context().subredditName === TEST_SUBREDDIT) {
      try {
        const hasPost = Boolean(await deps.redis.get(Keys.probe() + ':post'));
        await probe(deps, kind, !hasPost);
      } catch (error) {
        deps.log.event({ action: `probe.${kind}`, status: 'error', error: errorText(error) });
      }
    }
    return c.json({ status: 'success' }, 200);
  };
  app.post('/internal/triggers/install', lifecycle('install'));
  app.post('/internal/triggers/upgrade', lifecycle('upgrade'));

  const removal = (source: RemovalSource, postIdOf: (body: unknown) => string | null) =>
    job(source, async (c) => {
      const postId = postIdOf(await readJsonBody(c));
      // Every deletion or mod action in the subreddit arrives here; only ours are recorded.
      if (!postId) return null;
      const result = await markPostRemoved(deps, { postId, source });
      if (result.status === 'not-ours') return null;
      return {
        ok: true,
        detail: `${result.status} ${postId} day=${result.dayKey ?? '?'} canonical=${result.canonical} publication=${result.publicationState ?? 'none'}`,
      };
    });
  app.post('/internal/triggers/post-delete', removal('post-delete', deletedPostFromTrigger));
  app.post('/internal/triggers/mod-action', removal('mod-action', removedPostFromModAction));

  // ------------------------------------------------------------ moderator menu

  /** "Post today's daily": the same ensureDailyPublished as the daily task. */
  app.post('/internal/menu/post-daily', async (c) => {
    const { userId } = deps.context();
    const moderator = userId ? await deps.reddit.isModerator(userId).catch(() => false) : false;
    if (!userId || !moderator) return c.json<UiResponse>({ showToast: 'Moderators only' }, 200);
    let toast: string;
    const started = deps.clock.now();
    try {
      const result = await ensureDailyPublished(deps, {
        dayKey: dayKeyOf(deps.clock.now()),
        actor: { kind: 'moderator', userId },
        prepareMissing,
      });
      await recordHealth(deps, 'menu-post-daily', publicationOk(result), describePublication(result));
      toast = toastFor(result);
    } catch (error) {
      await recordHealth(deps, 'menu-post-daily', false, `ERROR ${errorText(error)}`);
      deps.log.event({ action: 'job.menu-post-daily', status: 'error', durationMs: deps.clock.now() - started, error: errorText(error) });
      toast = 'The game service is unavailable. Nothing was posted; try again.';
    }
    return c.json<UiResponse>({ showToast: toast }, 200);
  });

  /**
   * "Moderator tools": opens today's live canonical post, otherwise the newest
   * live app post (for example the platform check post), where the client
   * offers the tools. Read-only; the tools re-check authority on every call.
   */
  app.post('/internal/menu/mod-tools', async (c) => {
    const { userId, subredditName } = deps.context();
    const moderator = userId ? await deps.reddit.isModerator(userId).catch(() => false) : false;
    if (!userId || !moderator) return c.json<UiResponse>({ showToast: 'Moderators only' }, 200);
    try {
      const target = await moderatorToolsPost(deps);
      if (target) return c.json<UiResponse>({ navigateTo: postUrl(target, subredditName) }, 200);
      return c.json<UiResponse>({ showToast: NO_APP_POST }, 200);
    } catch (error) {
      deps.log.event({ action: 'menu.mod-tools', status: 'error', error: errorText(error) });
      return c.json<UiResponse>({ showToast: 'The game service is unavailable. Try again.' }, 200);
    }
  });

  return app;
};

export const NO_APPROVED_TODAY = 'No approved challenge for today. Open Moderator tools to prepare and approve one.';

export const NO_APP_POST = 'There is no Beaver Breakaway post in this subreddit yet, so the tools have nowhere to open.';

/** How many newest app posts the menu looks through. */
const MENU_SCAN = 25;

/**
 * Where "Moderator tools" opens: today's live canonical post; else the newest
 * live app post in the listing; else the stored platform check post, read
 * directly because a fresh post may not be listed yet.
 */
export const moderatorToolsPost = async (deps: Deps): Promise<string | null> => {
  const { record } = await loadPublication(deps, dayKeyOf(deps.clock.now()));
  const canonical = record?.state === 'PUBLISHED' && record.postId ? await readPost(deps, record.postId) : null;
  if (canonical?.canonical && canonical.removedAt === null) return canonical.postId;
  const newest = (await deps.reddit.listRecentAppPosts(MENU_SCAN).catch(() => [])).find((post) => !post.removed);
  if (newest) return newest.postId;
  const probeId = await deps.redis.get(Keys.probe() + ':post');
  const probe = probeId ? await deps.reddit.getPost(probeId).catch(() => null) : null;
  return probe && !probe.removed ? probe.postId : null;
};

/** A canonical post's Reddit URL (`t3_` prefix dropped). */
export const postUrl = (postId: string, subredditName: string | undefined): string => {
  const id = postId.replace(/^t3_/, '');
  return subredditName ? `https://www.reddit.com/r/${subredditName}/comments/${id}/` : `https://www.reddit.com/comments/${id}/`;
};
