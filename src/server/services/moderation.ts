import type {
  ContentState,
  ContentSummary,
  ContentView,
  ModApproveRequest,
  ModApproveResponse,
  ModBundledImport,
  ModDayView,
  ModExcludeResponse,
  ModPrepareResponse,
  ModPrepareResult,
  ModQueueDay,
  ModRankingsResponse,
  ModSettingsResponse,
  ModStatus,
  ModVoidResponse,
  ModExcludeRequest,
  ModImportResponse,
  ModSettingsRequest,
  ModVoidRequest,
  PublicationView,
  QueueEntry,
} from '../../shared/contracts/api.ts';
import { buildValidationReport, materialize, parseTemplate, planBatch, type ChallengeTemplate } from '../../shared/challenges/index.ts';
import { HASH_PATTERN, parseManifest, type DailyManifest, type FieldError } from '../../shared/contracts/manifest.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import {
  Keys,
  QUEUE_WARNING_DEPTH,
  type ChallengeRecord,
  type ContentRecord,
  type PublicationRecord,
  type Settings,
} from '../../shared/contracts/storage.ts';
import {
  addDays,
  competitionState,
  dailyNumber,
  dayKeyOf,
  dayWindow,
  isDayKey,
  isoOf,
  type DayKey,
} from '../../shared/contracts/time.ts';
import { fail } from '../routes/http.ts';
import {
  abort,
  commit,
  decodeJson,
  loadChallenge,
  readBest,
  readDayIndex,
  readExclusions,
  readHistogram,
  readPost,
  readSettings,
  rankInHistogram,
  setWithExpiry,
  withTransaction,
} from '../storage/index.ts';
import { AUDIT_TEXT_MAX, buildAudit, playerRef, queueAudit, readRecentAudit, recordAudit } from './audit.ts';
import { readCleanupCursor } from './cleanup.ts';
import { defaultSettings } from './lifecycle.ts';
import {
  MAX_RECONCILE_ATTEMPTS,
  approvedFutureDays,
  challengeExpiry,
  contentExpiry,
  isUncertain,
  loadPublication,
  type ModeratorActor,
} from './publication.ts';
import { standInName } from './names.ts';
import { excludePlayer, restorePlayer } from './ranking.ts';

/**
 * Owner: A70. Moderator content and competition operations
 * (DAILY "Content lifecycle", "Queue exhaustion and missed days";
 * POSTING "Initialization and settings"; BACKEND "Leaderboard and ties").
 *
 * Callers (routes/mod.ts) have already verified moderator authority. Every
 * mutation here writes an audit record through services/audit.ts. Approval
 * binds one exact content hash to its own day; a frozen or publishing day is
 * never edited; nothing here invents content.
 */

/** Days ahead a manifest may be imported for. */
export const MAX_IMPORT_AHEAD_DAYS = 60;
/** The moderator queue view covers today and the next six days. */
export const QUEUE_VIEW_DAYS = 7;
export const MOD_PAGE_SIZE = 25;
export const REASON_MIN = 3;
export const REASON_MAX = AUDIT_TEXT_MAX;
/** Newest content-index entries read for the recent-imports list. */
const IMPORT_SCAN = 200;
/** Audit records shown in the status. */
const AUDIT_VIEW = 30;
const CLEANUP_BACKLOG_CAP = 1000;
/** Moderators and approvers whose names can't be looked up: never an invented name, which would misattribute their actions (D-045). */
const UNAVAILABLE_NAME = 'Unavailable player';

// ---------------------------------------------------------------- shared helpers

const CONTENT_STATES: readonly ContentState[] = ['DRAFT', 'VALIDATED', 'APPROVED', 'FROZEN'];

const isContentRecord = (value: unknown): value is ContentRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.contentHash === 'string' &&
    HASH_PATTERN.test(v.contentHash) &&
    CONTENT_STATES.includes(v.state as ContentState) &&
    typeof v.manifest === 'object' &&
    v.manifest !== null &&
    Number.isSafeInteger(v.importedAt)
  );
};

export const readContent = async (deps: Deps, hash: string): Promise<ContentRecord | null> => {
  if (!HASH_PATTERN.test(hash)) return null;
  const raw = await deps.redis.get(Keys.content(hash));
  return raw === undefined ? null : decodeJson(deps, raw, 'content', isContentRecord);
};

/** A trimmed, single-line moderator reason of REASON_MIN..REASON_MAX characters. */
export const parseReason = (value: unknown): string => {
  if (typeof value !== 'string') return fail('INPUT_INVALID', 'A reason is required');
  // eslint-disable-next-line no-control-regex
  const reason = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (reason.length < REASON_MIN) return fail('INPUT_INVALID', `Give a reason of at least ${REASON_MIN} characters`);
  if (reason.length > REASON_MAX) return fail('INPUT_INVALID', `Keep the reason under ${REASON_MAX} characters`);
  return reason;
};

const today = (deps: Deps): DayKey => dayKeyOf(deps.clock.now());

const nameResolver = (deps: Deps, unavailable: (userId: string) => string = () => UNAVAILABLE_NAME): ((userId: string) => Promise<string>) => {
  const cache = new Map<string, Promise<string>>();
  return (userId) => {
    let name = cache.get(userId);
    if (!name) {
      name = deps.reddit
        .displayName(userId)
        .then((found) => (found && found.trim() ? found : unavailable(userId)))
        .catch(() => unavailable(userId));
      cache.set(userId, name);
    }
    return name;
  };
};

/**
 * A ranked player as the public leaderboard names them, so a moderator can
 * match a reported row: the Reddit name, or the day's stand-in marked as one (D-045).
 */
const playerResolver = (deps: Deps, dayKey: DayKey): ((userId: string) => Promise<string>) =>
  nameResolver(deps, (userId) => `${standInName(dayKey, userId)} (name unavailable)`);

/** Audit actors are user IDs or `system:<source>`; show moderators by name. */
const actorName = async (actor: string, resolve: (userId: string) => Promise<string>): Promise<string> =>
  actor.startsWith('system:') ? `system (${actor.slice(7)})` : resolve(actor);

const describeFieldErrors = (errors: readonly FieldError[]): string => {
  const shown = errors.slice(0, 8).map((e) => `${e.path || '(manifest)'}: ${e.message}`);
  const more = errors.length > shown.length ? `; and ${errors.length - shown.length} more` : '';
  return `The manifest has ${errors.length} problem${errors.length === 1 ? '' : 's'}: ${shown.join('; ')}${more}`;
};

// ---------------------------------------------------------------- import

/**
 * Imports one manifest (DAILY "Required authoring tools": moderator import
 * and preview). A structurally invalid manifest fails with field-level
 * errors (D04). Otherwise the content validator and route simulation run
 * and the record is stored by its exact hash as VALIDATED (report ok) or
 * DRAFT. An APPROVED or FROZEN record with the same hash is never downgraded.
 */
export const importManifest = async (deps: Deps, input: unknown, actor: ModeratorActor): Promise<ModImportResponse> => {
  const parsed = parseManifest(input);
  if (!parsed.ok) return fail('INPUT_INVALID', describeFieldErrors(parsed.errors));
  const manifest = parsed.value;
  const now = deps.clock.now();
  const day = today(deps);
  if (manifest.dayKey < day) return fail('INPUT_INVALID', `${manifest.dayKey} has already closed; import content for today or a later day`);
  if (manifest.dayKey > addDays(day, MAX_IMPORT_AHEAD_DAYS)) {
    return fail('INPUT_INVALID', `Import content at most ${MAX_IMPORT_AHEAD_DAYS} days ahead`);
  }
  const report = buildValidationReport(manifest, isoOf(now), { invariantStride: 3 });
  if (report.contentHash !== manifest.contentHash) return fail('INPUT_INVALID', 'The validation report names a different content hash');
  const state: ContentState = report.ok ? 'VALIDATED' : 'DRAFT';
  const hash = manifest.contentHash;

  const result = await withTransaction<ModImportResponse>(deps.redis, [Keys.content(hash)], async () => {
    const existing = await readContent(deps, hash);
    if (existing && (existing.state === 'APPROVED' || existing.state === 'FROZEN')) {
      return abort({ contentHash: hash, state: existing.state, report: existing.report ?? report });
    }
    const record: ContentRecord = {
      contentHash: hash,
      state,
      manifest,
      report,
      importedBy: actor.userId,
      importedAt: now,
      approvedBy: null,
      approvedAt: null,
    };
    const audit = buildAudit(deps, {
      actor: actor.userId,
      action: 'content.import',
      dayKey: manifest.dayKey,
      reason: `imported ${manifest.challengeId} (${state})`,
      detail: `hash=${hash} state=${state} errors=${report.issues.filter((i) => i.severity === 'error').length}`,
    });
    return commit({ contentHash: hash, state, report }, async (tx) => {
      await setWithExpiry(tx, Keys.content(hash), JSON.stringify(record), contentExpiry(manifest.dayKey));
      await tx.zAdd(Keys.contentIndex(), { member: hash, score: now });
      await queueAudit(tx, audit);
    });
  });
  if (result.status === 'conflict') return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', 1000);
  return result.value;
};


/** Imports bundled reviewed drafts as content records. Never approves anything. */
export const importBundledDrafts = async (
  deps: Deps,
  drafts: readonly unknown[],
  actor: ModeratorActor
): Promise<ModBundledImport[]> => {
  const results: ModBundledImport[] = [];
  for (const [file, draft] of drafts.entries()) {
    const dayKey = typeof draft === 'object' && draft !== null && isDayKey((draft as { dayKey?: unknown }).dayKey)
      ? (draft as { dayKey: DayKey }).dayKey
      : null;
    try {
      const imported = await importManifest(deps, draft, actor);
      results.push({ file, dayKey, contentHash: imported.contentHash, state: imported.state, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'import failed';
      results.push({ file, dayKey, contentHash: null, state: null, error: message.slice(0, 300) });
    }
  }
  return results;
};

// ---------------------------------------------------------------- prepare from templates

export const PREPARE_DEFAULT_DAYS = 7;
export const PREPARE_MAX_DAYS = 14;

/**
 * Materializes the bundled templates for `days` days from `startDay` (C6,
 * D-034), so a moderator can get content for any dates. Daily #1 and the
 * template rotation are anchored at the launch day, or at the start day when
 * none is set, so preparing again gives the same hashes (idempotent). Each
 * new manifest goes through importManifest (validation, route simulation,
 * VALIDATED or DRAFT, audited). Nothing is approved; frozen, publishing and
 * pre-launch days are skipped.
 */
export const prepareDays = async (
  deps: Deps,
  request: { startDay: DayKey; days: number },
  actor: ModeratorActor,
  templates: readonly unknown[]
): Promise<ModPrepareResponse> => {
  const { startDay, days } = request;
  const launchDay = (await readSettings(deps))?.launchDay ?? null;
  const anchorDay = launchDay ?? startDay;
  const byId = new Map<string, ChallengeTemplate>();
  for (const input of templates) {
    const parsed = parseTemplate(input);
    if (parsed.ok) byId.set(parsed.value.templateId, parsed.value);
  }
  const queue = await deps.redis.hGetAll(Keys.queue());
  const results: ModPrepareResult[] = [];
  for (const slot of planBatch({ startDay, days, anchorDay })) {
    const base = { ...slot, contentHash: null, state: null, approvedHash: queue[slot.dayKey] ?? null, detail: null };
    const skip = (detail: string): void => void results.push({ ...base, status: 'skipped', detail });
    if (slot.dailyNumber < 1) {
      skip(`before the launch day ${anchorDay}`);
      continue;
    }
    if ((await deps.redis.hGet(Keys.dayChallenge(), slot.dayKey)) !== undefined) {
      skip('already frozen for publication');
      continue;
    }
    const publication = (await loadPublication(deps, slot.dayKey)).record;
    if (publication && publication.state !== 'READY' && publication.state !== 'FAILED') {
      skip(`publication in progress (${publication.state})`);
      continue;
    }
    const template = byId.get(slot.templateId);
    if (!template) {
      results.push({ ...base, status: 'failed', detail: `template ${slot.templateId} is not bundled` });
      continue;
    }
    let manifest: DailyManifest;
    try {
      manifest = materialize(template, { dayKey: slot.dayKey, dailyNumber: slot.dailyNumber });
    } catch (error) {
      results.push({ ...base, status: 'failed', detail: `materialize failed: ${error instanceof Error ? error.message : 'error'}`.slice(0, 200) });
      continue;
    }
    const existing = await readContent(deps, manifest.contentHash);
    if (existing) {
      results.push({ ...base, status: 'existing', contentHash: manifest.contentHash, state: existing.state });
      continue;
    }
    try {
      const imported = await importManifest(deps, manifest, actor);
      results.push({ ...base, status: 'imported', contentHash: imported.contentHash, state: imported.state });
    } catch (error) {
      results.push({ ...base, status: 'failed', detail: (error instanceof Error ? error.message : 'import failed').slice(0, 200) });
    }
  }
  const count = (status: ModPrepareResult['status']): number => results.filter((r) => r.status === status).length;
  await recordAudit(deps, {
    actor: actor.userId,
    action: 'content.prepare',
    dayKey: startDay,
    reason: `prepared ${days} day(s) from ${startDay} using the bundled templates`,
    detail: `imported=${count('imported')} existing=${count('existing')} skipped=${count('skipped')} failed=${count('failed')} anchor=${anchorDay}`,
  });
  return { startDay, days, anchorDay, launchDay, results };
};

// ---------------------------------------------------------------- approval


type Refusal = { refusal: string; status?: never } | ModApproveResponse;

const APPROVE_REFUSALS: Readonly<Record<string, ['CONFLICT' | 'NOT_FOUND' | 'INPUT_INVALID', string]>> = {
  FROZEN: ['CONFLICT', "That day's challenge is frozen for publication and can no longer be edited."],
  PUBLISHING: ['CONFLICT', 'That day is being published or has a publication record; it can no longer be edited.'],
  MISSING: ['NOT_FOUND', 'No imported content has that hash.'],
  WRONG_DAY: ['INPUT_INVALID', 'Content can only be approved for the day its manifest names.'],
  INVALID: ['CONFLICT', 'The stored manifest no longer matches its hash; import it again.'],
  NOT_VALIDATED: ['CONFLICT', 'Only content whose validation report passed can be approved.'],
  DAILY_NUMBER: ['CONFLICT', "The manifest's daily number does not match the launch day. Fix the launch day or the manifest."],
};

/**
 * Approves one exact validated hash for its own day (D03: approval binds the
 * hash; an edited manifest has a new hash and needs its own approval). An
 * unpublished day's approval may be replaced; the replaced content returns to
 * VALIDATED. A day that is frozen or has any publication in progress or done
 * is never edited.
 */
export const approveContent = async (deps: Deps, request: ModApproveRequest, actor: ModeratorActor): Promise<ModApproveResponse> => {
  const { dayKey, contentHash } = request;
  if (dayKey < today(deps)) return fail('CONFLICT', 'That day has closed; its content can no longer change.');
  const settings = await readSettings(deps);
  const current = await deps.redis.hGet(Keys.queue(), dayKey);
  const previous = current !== undefined && current !== contentHash ? current : null;
  const keys = [Keys.queue(), Keys.dayChallenge(), Keys.publish(dayKey), Keys.content(contentHash)];
  if (previous && HASH_PATTERN.test(previous)) keys.push(Keys.content(previous));

  const result = await withTransaction<Refusal>(deps.redis, keys, async () => {
    if ((await deps.redis.hGet(Keys.queue(), dayKey)) !== current) return abort({ refusal: 'RETRY' });
    if ((await deps.redis.hGet(Keys.dayChallenge(), dayKey)) !== undefined) return abort({ refusal: 'FROZEN' });
    const publication = (await loadPublication(deps, dayKey)).record;
    if (publication && publication.state !== 'READY' && publication.state !== 'FAILED') return abort({ refusal: 'PUBLISHING' });
    const content = await readContent(deps, contentHash);
    if (!content) return abort({ refusal: 'MISSING' });
    if (content.state === 'FROZEN') return abort({ refusal: 'FROZEN' });
    const parsed = parseManifest(content.manifest);
    if (!parsed.ok || parsed.value.contentHash !== contentHash) return abort({ refusal: 'INVALID' });
    if (parsed.value.dayKey !== dayKey) return abort({ refusal: 'WRONG_DAY' });
    if (content.state === 'DRAFT' || !content.report?.ok || content.report.contentHash !== contentHash) {
      return abort({ refusal: 'NOT_VALIDATED' });
    }
    if (settings?.launchDay && dailyNumber(settings.launchDay, dayKey) !== parsed.value.dailyNumber) {
      return abort({ refusal: 'DAILY_NUMBER' });
    }
    if (current === contentHash && content.state === 'APPROVED') {
      return abort({ dayKey, contentHash, status: 'already-approved', replaced: null });
    }
    const now = deps.clock.now();
    const old = previous ? await readContent(deps, previous) : null;
    const approved: ContentRecord = { ...content, state: 'APPROVED', approvedBy: actor.userId, approvedAt: now };
    const audit = buildAudit(deps, {
      actor: actor.userId,
      action: previous ? 'content.replace' : 'content.approve',
      dayKey,
      reason: previous ? `replaced the approved challenge with ${parsed.value.challengeId}` : `approved ${parsed.value.challengeId}`,
      detail: `hash=${contentHash}${previous ? ` replaced=${previous}` : ''}`,
    });
    const value: ModApproveResponse = { dayKey, contentHash, status: previous ? 'replaced' : 'approved', replaced: previous };
    return commit(value, async (tx) => {
      await setWithExpiry(tx, Keys.content(contentHash), JSON.stringify(approved), contentExpiry(dayKey));
      if (old && old.state === 'APPROVED' && previous) {
        const cleared: ContentRecord = { ...old, state: 'VALIDATED', approvedBy: null, approvedAt: null };
        await setWithExpiry(tx, Keys.content(previous), JSON.stringify(cleared), contentExpiry(dayKey));
      }
      await tx.hSet(Keys.queue(), { [dayKey]: contentHash });
      await queueAudit(tx, audit);
    });
  });
  if (result.status === 'conflict') return fail('STORAGE_UNAVAILABLE', 'The queue changed while approving. Try again.', 1000);
  const value = result.value;
  if ('refusal' in value) {
    if (value.refusal === 'RETRY') return fail('CONFLICT', 'The queue changed while approving. Refresh and try again.');
    const [code, message] = APPROVE_REFUSALS[value.refusal] ?? ['CONFLICT', 'That content cannot be approved.'];
    return fail(code, message);
  }
  return value;
};

// ---------------------------------------------------------------- void

/**
 * Voids a frozen day's competition (D09). The reason is shown to players
 * with the void state. Ranked starts and submissions stop because the
 * session and submission services read `voided`; existing receipts are kept.
 */
export const voidDay = async (deps: Deps, request: ModVoidRequest, actor: ModeratorActor): Promise<ModVoidResponse> => {
  const { dayKey } = request;
  const reason = parseReason(request.reason);
  const challengeId = await deps.redis.hGet(Keys.dayChallenge(), dayKey);
  if (challengeId === undefined) return fail('NOT_FOUND', 'That day has no frozen challenge to void.');
  const result = await withTransaction<ModVoidResponse | { refusal: string }>(deps.redis, [Keys.challenge(challengeId)], async () => {
    const loaded = await loadChallenge(deps, challengeId);
    if (!loaded.ok) return abort({ refusal: loaded.reason });
    if (loaded.record.voided) {
      return abort({ dayKey, challengeId, status: 'already-voided', voidReason: loaded.record.voided.reason });
    }
    const now = deps.clock.now();
    const record: ChallengeRecord = { ...loaded.record, voided: { reason, by: actor.userId, at: now } };
    const audit = buildAudit(deps, { actor: actor.userId, action: 'daily.void', dayKey, reason, detail: `challenge=${challengeId}` });
    return commit({ dayKey, challengeId, status: 'voided', voidReason: reason }, async (tx) => {
      await setWithExpiry(tx, Keys.challenge(challengeId), JSON.stringify(record), challengeExpiry(dayKey));
      await queueAudit(tx, audit);
    });
  });
  if (result.status === 'conflict') return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', 1000);
  if ('refusal' in result.value) return fail('CONFLICT', `The frozen challenge could not be read (${result.value.refusal}).`);
  return result.value;
};

// ---------------------------------------------------------------- settings

/** Days on or after `from` whose queue entry is APPROVED (not yet frozen) content for that day. */
export const approvedUpcomingDays = (deps: Deps, from: DayKey): Promise<DayKey[]> => approvedFutureDays(deps, addDays(from, -1));

/**
 * Enables or pauses future posting and sets the launch day. Frozen days are
 * never rewritten: the launch day is fixed once any day on or after it has
 * been frozen, and a new launch day must keep every approved day's number.
 * Enabling needs a launch day and at least one approved, unpublished day
 * from today on.
 */
export const updateSettings = async (deps: Deps, request: ModSettingsRequest, actor: ModeratorActor): Promise<ModSettingsResponse> => {
  const now = deps.clock.now();
  const day = today(deps);
  const result = await withTransaction<ModSettingsResponse | { refusal: string }>(
    deps.redis,
    [Keys.settings(), Keys.queue(), Keys.dayChallenge()],
    async () => {
      const current: Settings = (await readSettings(deps)) ?? defaultSettings(now);
      const next: Settings = { ...current };
      if (request.launchDay !== undefined && request.launchDay !== current.launchDay) {
        const launchDay = request.launchDay;
        if (launchDay < day) return abort({ refusal: 'The launch day cannot be in the past.' });
        const frozen = await readDayIndex(deps);
        const earliest = current.launchDay !== null && current.launchDay < launchDay ? current.launchDay : launchDay;
        if (frozen.some((entry) => entry.dayKey >= earliest)) {
          return abort({ refusal: 'The launch day is fixed once a daily on or after it has been published.' });
        }
        const upcoming = await approvedUpcomingDays(deps, day);
        const mismatched: string[] = [];
        for (const approvedDay of upcoming) {
          const hash = await deps.redis.hGet(Keys.queue(), approvedDay);
          const content = hash ? await readContent(deps, hash) : null;
          const number = content ? (content.manifest as DailyManifest).dailyNumber : null;
          if (number !== null && number !== dailyNumber(launchDay, approvedDay)) mismatched.push(`${approvedDay} (#${number})`);
        }
        if (mismatched.length > 0) {
          return abort({ refusal: `Approved days would not match that launch day: ${mismatched.slice(0, 5).join(', ')}.` });
        }
        next.launchDay = launchDay;
      }
      if (request.publishingEnabled !== undefined) next.publishingEnabled = request.publishingEnabled;
      if (next.publishingEnabled && (!current.publishingEnabled || next.launchDay !== current.launchDay)) {
        if (next.launchDay === null) return abort({ refusal: 'Set a launch day before enabling automatic posting.' });
        if ((await approvedUpcomingDays(deps, day)).length === 0) {
          return abort({ refusal: 'Approve at least one upcoming day before enabling automatic posting.' });
        }
      }
      const view = { publishingEnabled: next.publishingEnabled, launchDay: next.launchDay };
      if (next.publishingEnabled === current.publishingEnabled && next.launchDay === current.launchDay) {
        return abort({ status: 'unchanged', settings: view });
      }
      const changes = [
        next.publishingEnabled !== current.publishingEnabled ? `posting ${next.publishingEnabled ? 'enabled' : 'paused'}` : null,
        next.launchDay !== current.launchDay ? `launch day ${current.launchDay ?? 'unset'} -> ${next.launchDay ?? 'unset'}` : null,
      ].filter((part): part is string => part !== null);
      const audit = buildAudit(deps, {
        actor: actor.userId,
        action: 'settings.update',
        dayKey: null,
        reason: changes.join('; '),
        detail: `publishingEnabled=${next.publishingEnabled} launchDay=${next.launchDay ?? 'unset'}`,
      });
      return commit({ status: 'updated', settings: view }, async (tx) => {
        await tx.set(Keys.settings(), JSON.stringify(next));
        await queueAudit(tx, audit);
      });
    }
  );
  if (result.status === 'conflict') return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', 1000);
  if ('refusal' in result.value) return fail('CONFLICT', result.value.refusal);
  return result.value;
};

// ---------------------------------------------------------------- rankings

export const USER_ID_PATTERN = /^t2_[A-Za-z0-9]{1,40}$/;


/** Exclude or restore one player's ranking for a day through A31 (L06); a reason is required for both. */
export const moderatePlayer = async (deps: Deps, request: ModExcludeRequest, actor: ModeratorActor): Promise<ModExcludeResponse> => {
  const reason = parseReason(request.reason);
  const { dayKey, userId } = request;
  const ref = playerRef(dayKey, userId);
  if (request.restore) {
    const outcome = await restorePlayer(deps, dayKey, userId, actor.userId);
    if (outcome.status === 'restored') {
      await recordAudit(deps, {
        actor: actor.userId,
        action: 'ranking.restore',
        dayKey,
        reason,
        detail: `player=${ref} score=${outcome.restoredScore ?? 'none'}`,
      });
    }
    return { dayKey, playerRef: ref, status: outcome.status, score: outcome.restoredScore };
  }
  const outcome = await excludePlayer(deps, dayKey, userId, reason, actor.userId);
  if (outcome.status === 'excluded') {
    await recordAudit(deps, {
      actor: actor.userId,
      action: 'ranking.exclude',
      dayKey,
      reason,
      detail: `player=${ref} score=${outcome.removedScore ?? 'none'}`,
    });
  }
  return { dayKey, playerRef: ref, status: outcome.status, score: outcome.removedScore };
};


/** Moderator-only: a day's ranked rows with user IDs, plus every exclusion, so a moderator can choose whom to exclude. */
export const readModRankings = async (deps: Deps, dayKey: DayKey, page: number): Promise<ModRankingsResponse> => {
  const resolve = playerResolver(deps, dayKey);
  const participants = await deps.redis.zCard(Keys.leaderboard(dayKey));
  const pages = Math.max(1, Math.ceil(participants / MOD_PAGE_SIZE));
  const start = (page - 1) * MOD_PAGE_SIZE;
  const members = await deps.redis.zRange(Keys.leaderboard(dayKey), start, start + MOD_PAGE_SIZE - 1, { reverse: true });
  const histogram = await readHistogram(deps, dayKey);
  const rows = await Promise.all(
    members.map(async ({ member, score }) => ({
      rank: rankInHistogram(histogram, score),
      userId: member,
      displayName: await resolve(member),
      score,
      playerRef: playerRef(dayKey, member),
    }))
  );
  const exclusions = [...(await readExclusions(deps, dayKey)).entries()].slice(0, 100);
  const excluded = await Promise.all(
    exclusions.map(async ([userId, record]) => ({
      userId,
      displayName: await resolve(userId),
      playerRef: playerRef(dayKey, userId),
      score: (await readBest(deps, dayKey, userId))?.score ?? null,
      reason: record.reason,
      excludedAt: isoOf(record.at),
      restoredAt: record.restoredAt === null ? null : isoOf(record.restoredAt),
    }))
  );
  excluded.sort((a, b) => (a.excludedAt < b.excludedAt ? 1 : -1));
  return { dayKey, page, pages, participants, rows, excluded };
};

// ---------------------------------------------------------------- status






export const publicationView = (record: PublicationRecord | null): PublicationView | null =>
  record && {
    dayKey: record.dayKey,
    challengeId: record.challengeId,
    contentHash: record.contentHash,
    state: record.state,
    attemptId: record.attemptId,
    postId: record.postId,
    lastTransitionAt: isoOf(record.lastTransitionAt),
    error: record.error,
    duplicates: record.duplicates,
  };

const summarize = (record: ContentRecord): ContentSummary => {
  const manifest = record.manifest;
  const issues = record.report?.issues ?? [];
  return {
    contentHash: record.contentHash,
    dayKey: manifest.dayKey,
    challengeId: manifest.challengeId,
    title: manifest.title,
    state: record.state,
    ok: record.report?.ok ?? false,
    errors: issues.filter((issue) => issue.severity === 'error').length,
    warnings: issues.filter((issue) => issue.severity === 'warning').length,
    importedAt: isoOf(record.importedAt),
  };
};

/** One content record for the moderator preview (manifest, report). */
export const readContentView = async (deps: Deps, hash: string): Promise<ContentView | null> => {
  const record = await readContent(deps, hash);
  if (!record) return null;
  const approvedBy = record.approvedBy ? await nameResolver(deps)(record.approvedBy) : null;
  return {
    contentHash: record.contentHash,
    state: record.state,
    manifest: record.manifest,
    report: record.report,
    importedAt: isoOf(record.importedAt),
    approvedBy,
    approvedAt: record.approvedAt === null ? null : isoOf(record.approvedAt),
  };
};

const dayView = async (deps: Deps, dayKey: DayKey, now: number): Promise<ModDayView> => {
  const record = (await loadPublication(deps, dayKey)).record;
  const challengeId = (await deps.redis.hGet(Keys.dayChallenge(), dayKey)) ?? null;
  const loaded = challengeId ? await loadChallenge(deps, challengeId) : null;
  const challenge = loaded?.ok ? loaded.record : null;
  const post = record?.postId ? await readPost(deps, record.postId) : null;
  return {
    dayKey,
    publication: publicationView(record),
    uncertain: isUncertain(record, now),
    needsModerator: record?.state === 'RECONCILE_REQUIRED' && record.reconcileAttempts >= MAX_RECONCILE_ATTEMPTS,
    competition: {
      state: competitionState(now, dayWindow(dayKey), challenge?.voided != null),
      challengeId,
      title: challenge?.manifest.title ?? null,
      dailyNumber: challenge?.manifest.dailyNumber ?? null,
      voidReason: challenge?.voided?.reason ?? null,
    },
    post: post ? { postId: post.postId, canonical: post.canonical, removed: post.removedAt !== null } : null,
  };
};

/** The moderator dashboard (POSTING "Initialization and settings" list). */
export const readModStatus = async (deps: Deps, bundled: number): Promise<ModStatus> => {
  const now = deps.clock.now();
  const day = dayKeyOf(now);
  const resolve = nameResolver(deps);
  const settings = (await readSettings(deps)) ?? defaultSettings(now);
  const days = [await dayView(deps, addDays(day, -1), now), await dayView(deps, day, now)];

  const queueHash = await deps.redis.hGetAll(Keys.queue());
  const frozenDays = new Map((await readDayIndex(deps)).map((entry) => [entry.dayKey, entry.challengeId]));
  const auditRecords = await readRecentAudit(deps, AUDIT_VIEW);
  const importedHashes = new Set(
    (await deps.redis.zRange(Keys.contentIndex(), 0, IMPORT_SCAN - 1, { reverse: true })).map(({ member }) => member)
  );
  const contents = new Map<string, ContentRecord>();
  for (const hash of new Set([...importedHashes, ...Object.values(queueHash)])) {
    const record = await readContent(deps, hash);
    if (record) contents.set(hash, record);
  }

  const week: ModQueueDay[] = [];
  const queue: QueueEntry[] = [];
  for (let i = 0; i < QUEUE_VIEW_DAYS; i += 1) {
    const dayKey = addDays(day, i);
    const hash = queueHash[dayKey];
    const record = hash ? contents.get(hash) : undefined;
    const entry: QueueEntry | null =
      hash && record
        ? {
            dayKey,
            challengeId: record.manifest.challengeId,
            title: record.manifest.title,
            contentHash: hash,
            state: record.state,
            approvedBy: record.approvedBy ? await resolve(record.approvedBy) : null,
            approvedAt: record.approvedAt === null ? null : isoOf(record.approvedAt),
          }
        : null;
    if (entry) queue.push(entry);
    const candidates = [...contents.values()]
      .filter((record) => record.manifest.dayKey === dayKey && record.contentHash !== hash)
      .map(summarize)
      .sort((a, b) => (a.importedAt < b.importedAt ? 1 : -1));
    week.push({
      dayKey,
      dailyNumber: settings.launchDay ? dailyNumber(settings.launchDay, dayKey) : null,
      entry,
      frozenChallengeId: frozenDays.get(dayKey) ?? null,
      candidates,
    });
  }

  const imports = [...contents.values()]
    .filter((record) => importedHashes.has(record.contentHash) && record.manifest.dayKey >= day)
    .map(summarize)
    .sort((a, b) => (a.importedAt < b.importedAt ? 1 : -1))
    .slice(0, 30);

  const healthRaw = await deps.redis.hGetAll(Keys.health());
  const health = Object.entries(healthRaw)
    .map(([job, raw]) => {
      try {
        const entry = JSON.parse(raw) as { at: number; ok: boolean; detail: string };
        return { job, at: isoOf(entry.at), ok: entry.ok === true, detail: String(entry.detail ?? '') };
      } catch {
        return { job, at: isoOf(now), ok: false, detail: 'unreadable health entry' };
      }
    })
    .sort((a, b) => (a.job < b.job ? -1 : 1));

  const audit = await Promise.all(
    auditRecords.map(async (record) => ({
      at: isoOf(record.at),
      action: record.action,
      actor: await actorName(record.actor, resolve),
      dayKey: record.dayKey,
      reason: record.reason,
      detail: record.detail,
    }))
  );

  const due = await deps.redis.zRangeByScore(Keys.expiryIndex(), 0, now, CLEANUP_BACKLOG_CAP + 1);
  const cursor = await readCleanupCursor(deps);
  const today = days[1];
  return {
    today: day,
    settings: { publishingEnabled: settings.publishingEnabled, launchDay: settings.launchDay },
    publication: today?.publication ?? null,
    queue,
    queueWarning: (await approvedFutureDays(deps, day)).length < QUEUE_WARNING_DEPTH,
    health,
    recentAudit: audit.slice(0, 20).map(({ at, action, actor, reason }) => ({ at, action, actor, reason })),
    serverNow: isoOf(now),
    days,
    week,
    imports,
    audit,
    storage: { ok: health.every((entry) => entry.ok), failing: health.filter((entry) => !entry.ok).map((entry) => entry.job) },
    cleanup: {
      backlog: Math.min(due.length, CLEANUP_BACKLOG_CAP),
      backlogCapped: due.length > CLEANUP_BACKLOG_CAP,
      lastCompletedAt: cursor?.completedAt ? isoOf(cursor.completedAt) : null,
      inProgress: cursor !== null && cursor.completedAt === null,
    },
    bundled,
  };
};
