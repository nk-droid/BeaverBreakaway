import type { Context } from 'hono';
import { Hono } from 'hono';
import type {
  ModApproveRequest,
  ModExcludeRequest,
  ModReconcileRequest,
  ModSettingsRequest,
  ModVoidRequest,
} from '../../shared/contracts/api.ts';
import { HASH_PATTERN, MAX_MANIFEST_BYTES } from '../../shared/contracts/manifest.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { addDays, dayKeyOf, isDayKey, type DayKey } from '../../shared/contracts/time.ts';
import { BUNDLED_DAILIES } from '../content/bundledDailies.ts';
import { BUNDLED_TEMPLATES } from '../content/bundledTemplates.ts';
import { recordAudit } from '../services/audit.ts';
import { normalizePostId } from '../services/lifecycle.ts';
import {
  USER_ID_PATTERN,
  PREPARE_DEFAULT_DAYS,
  PREPARE_MAX_DAYS,
  approveContent,
  importBundledDrafts,
  importManifest,
  moderatePlayer,
  prepareDays,
  publicationView,
  readContentView,
  readModRankings,
  readModStatus,
  updateSettings,
  voidDay,
} from '../services/moderation.ts';
import {
  adoptPost,
  ensureDailyPublished,
  loadPublication,
  reconcile,
  retryCreate,
  type ModeratorActor,
  type PublishResult,
} from '../services/publication.ts';
import { ApiFailure, fail, handle, parseJson, readBody, requireModerator } from './http.ts';

/**
 * Owner: A70. /api/mod/* (BACKEND "Endpoint inventory"). Every handler
 * independently verifies moderator authority with the platform before it
 * reads anything else; a role, user ID or flag in a request is never
 * trusted. Dates are bounded server-side. Mutations are audited by the
 * services they call.
 */

export type ModRouteOptions = {
  /** Reviewed drafts offered for import; defaults to the generated bundle of content/dailies. */
  bundledDrafts?: () => Promise<readonly unknown[]>;
  /** Templates materialized by the prepare action; defaults to the generated bundle of content/templates. */
  bundledTemplates?: () => Promise<readonly unknown[]>;
};

/** Body caps. An import carries one manifest; everything else is tiny. */
export const MOD_IMPORT_MAX_BYTES = MAX_MANIFEST_BYTES + 256;
export const MOD_BODY_MAX_BYTES = 2048;
/** How far back moderators may reconcile, adopt, void or moderate rankings. */
export const MOD_LOOKBACK_DAYS = 30;

type Obj = Record<string, unknown>;

/** Moderator or MOD_REQUIRED (also for a signed-out caller), checked with the platform on every request. */
const requireMod = async (deps: Deps): Promise<ModeratorActor> => {
  try {
    const { userId } = await requireModerator(deps);
    return { kind: 'moderator', userId };
  } catch (error) {
    if (error instanceof ApiFailure && error.error.code === 'AUTH_REQUIRED') return fail('MOD_REQUIRED', 'Moderators only');
    throw error;
  }
};

const readObject = async (c: Context, maxBytes: number, allowed: readonly string[]): Promise<Obj> => {
  const body = parseJson(await readBody(c, maxBytes));
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail('INPUT_INVALID', 'Request must be a JSON object');
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) return fail('INPUT_INVALID', `Unknown field: ${unknown[0]}`);
  return body as Obj;
};

const dayIn = (value: unknown, from: DayKey, to: DayKey, label = 'dayKey'): DayKey => {
  if (!isDayKey(value)) return fail('INPUT_INVALID', `${label} must be a date like 2026-12-05`);
  if (value < from || value > to) return fail('INPUT_INVALID', `${label} must be between ${from} and ${to}`);
  return value;
};

const hashOf = (value: unknown): string => {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) return fail('INPUT_INVALID', 'contentHash must be 64 lowercase hex characters');
  return value;
};

/** A publication outcome and the day's record after it. */
const outcome = async (deps: Deps, result: PublishResult): Promise<{ result: PublishResult; publication: ReturnType<typeof publicationView> }> => ({
  result,
  publication: publicationView((await loadPublication(deps, result.dayKey)).record),
});

export const createModRoutes = (deps: Deps, options: ModRouteOptions = {}): Hono => {
  const app = new Hono();
  const bundled = options.bundledDrafts ?? (async () => BUNDLED_DAILIES);
  const templates = options.bundledTemplates ?? (async () => BUNDLED_TEMPLATES);
  const today = (): DayKey => dayKeyOf(deps.clock.now());

  app.get(
    '/api/mod/status',
    handle(async (c) => {
      await requireMod(deps);
      return c.json(await readModStatus(deps, (await bundled()).length));
    })
  );

  app.get(
    '/api/mod/content/:hash',
    handle(async (c) => {
      await requireMod(deps);
      const view = await readContentView(deps, hashOf(c.req.param('hash')));
      return view ? c.json(view) : fail('NOT_FOUND', 'No imported content has that hash.');
    })
  );

  app.get(
    '/api/mod/leaderboard',
    handle(async (c) => {
      await requireMod(deps);
      const day = today();
      const dayKey = dayIn(c.req.query('day') ?? day, addDays(day, -MOD_LOOKBACK_DAYS), day, 'day');
      const pageRaw = c.req.query('page') ?? '1';
      if (!/^[1-9][0-9]{0,4}$/.test(pageRaw)) return fail('INPUT_INVALID', 'page must be a whole number from 1');
      return c.json(await readModRankings(deps, dayKey, Number(pageRaw)));
    })
  );

  app.post(
    '/api/mod/challenges/import',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_IMPORT_MAX_BYTES, ['manifest']);
      if (!('manifest' in body)) return fail('INPUT_INVALID', 'manifest is required');
      return c.json(await importManifest(deps, body.manifest, actor));
    })
  );

  app.post(
    '/api/mod/challenges/import-bundled',
    handle(async (c) => {
      const actor = await requireMod(deps);
      await readObject(c, MOD_BODY_MAX_BYTES, []);
      const drafts = await bundled();
      if (drafts.length === 0) return fail('NOT_FOUND', 'No reviewed drafts are bundled with this build. Paste them instead.');
      return c.json({ results: await importBundledDrafts(deps, drafts, actor) });
    })
  );

  app.post(
    '/api/mod/challenges/prepare',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['startDay', 'days']);
      const day = today();
      const startDay = body.startDay === undefined ? day : dayIn(body.startDay, day, addDays(day, 60), 'startDay');
      const days = body.days === undefined ? PREPARE_DEFAULT_DAYS : body.days;
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > PREPARE_MAX_DAYS) {
        return fail('INPUT_INVALID', `days must be a whole number from 1 to ${PREPARE_MAX_DAYS}`);
      }
      return c.json(await prepareDays(deps, { startDay, days }, actor, await templates()));
    })
  );

  app.post(
    '/api/mod/challenges/approve',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['dayKey', 'contentHash']);
      const day = today();
      const request: ModApproveRequest = {
        dayKey: dayIn(body.dayKey, day, addDays(day, 60)),
        contentHash: hashOf(body.contentHash),
      };
      return c.json(await approveContent(deps, request, actor));
    })
  );

  app.post(
    '/api/mod/daily/ensure',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['dayKey']);
      const day = today();
      // Only today's post can be created; the date only confirms what the moderator saw.
      if (body.dayKey !== day) return fail('INPUT_INVALID', `Only today's post can be created (today is ${day} UTC)`);
      const result = await ensureDailyPublished(deps, { dayKey: day, actor });
      await recordAudit(deps, {
        actor: actor.userId,
        action: 'daily.ensure',
        dayKey: day,
        reason: "create today's missing post",
        detail: `status=${result.status}${result.postId ? ` post=${result.postId}` : ''}${result.detail ? ` (${result.detail})` : ''}`,
      });
      return c.json(await outcome(deps, result));
    })
  );

  app.post(
    '/api/mod/daily/reconcile',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['dayKey', 'action', 'postId']);
      const day = today();
      const request: ModReconcileRequest = {
        dayKey: dayIn(body.dayKey, addDays(day, -MOD_LOOKBACK_DAYS), day),
        action:
          body.action === 'reconcile' || body.action === 'adopt' || body.action === 'retry-create'
            ? body.action
            : fail('INPUT_INVALID', 'action must be reconcile, adopt or retry-create'),
      };
      if (request.action === 'adopt') {
        const postId = normalizePostId(body.postId);
        if (!postId) return fail('INPUT_INVALID', 'postId must be a Reddit post ID like t3_abc123');
        return c.json(await outcome(deps, await adoptPost(deps, { dayKey: request.dayKey, postId, actor })));
      }
      if (body.postId !== undefined) return fail('INPUT_INVALID', 'postId is only used with adopt');
      if (request.action === 'retry-create') {
        // Audited inside retryCreate with its possible-duplicate consequence.
        return c.json(await outcome(deps, await retryCreate(deps, { dayKey: request.dayKey, actor })));
      }
      const result = await reconcile(deps, request.dayKey, actor);
      await recordAudit(deps, {
        actor: actor.userId,
        action: 'daily.reconcile',
        dayKey: request.dayKey,
        reason: 'read-only check for the uncertain post',
        detail: `status=${result.status}${result.postId ? ` post=${result.postId}` : ''}`,
      });
      return c.json(await outcome(deps, result));
    })
  );

  app.post(
    '/api/mod/daily/void',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['dayKey', 'reason']);
      const day = today();
      const request: ModVoidRequest = {
        dayKey: dayIn(body.dayKey, addDays(day, -MOD_LOOKBACK_DAYS), day),
        reason: typeof body.reason === 'string' ? body.reason : '',
      };
      return c.json(await voidDay(deps, request, actor));
    })
  );

  app.post(
    '/api/mod/leaderboard/exclude',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['dayKey', 'userId', 'reason', 'restore']);
      const day = today();
      if (typeof body.userId !== 'string' || !USER_ID_PATTERN.test(body.userId)) {
        return fail('INPUT_INVALID', 'userId must be a Reddit user ID like t2_abc123');
      }
      if (body.restore !== undefined && typeof body.restore !== 'boolean') return fail('INPUT_INVALID', 'restore must be true or false');
      const request: ModExcludeRequest = {
        dayKey: dayIn(body.dayKey, addDays(day, -MOD_LOOKBACK_DAYS), day),
        userId: body.userId,
        reason: typeof body.reason === 'string' ? body.reason : '',
        restore: body.restore === true,
      };
      return c.json(await moderatePlayer(deps, request, actor));
    })
  );

  app.post(
    '/api/mod/settings',
    handle(async (c) => {
      const actor = await requireMod(deps);
      const body = await readObject(c, MOD_BODY_MAX_BYTES, ['publishingEnabled', 'launchDay']);
      const request: ModSettingsRequest = {};
      if (body.publishingEnabled !== undefined) {
        if (typeof body.publishingEnabled !== 'boolean') return fail('INPUT_INVALID', 'publishingEnabled must be true or false');
        request.publishingEnabled = body.publishingEnabled;
      }
      if (body.launchDay !== undefined) {
        if (!isDayKey(body.launchDay)) return fail('INPUT_INVALID', 'launchDay must be a date like 2026-12-05');
        request.launchDay = body.launchDay;
      }
      if (request.publishingEnabled === undefined && request.launchDay === undefined) {
        return fail('INPUT_INVALID', 'Nothing to change');
      }
      return c.json(await updateSettings(deps, request, actor));
    })
  );

  return app;
};
