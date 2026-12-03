import type { PublicationState } from '../../shared/contracts/api.ts';
import { parseManifest, postDataFor, type DailyManifest } from '../../shared/contracts/manifest.ts';
import type { AppPost, CreatePostOutcome, Deps, LogEvent, RedisPort, RedisTx } from '../../shared/contracts/platform.ts';
import {
  Keys,
  Retention,
  type AuditRecord,
  type ChallengeRecord,
  type ContentRecord,
  type PostRecord,
  type PublicationRecord,
  type Settings,
} from '../../shared/contracts/storage.ts';
import { dailyNumber, dayWindow, isDayKey, type DayKey } from '../../shared/contracts/time.ts';

/**
 * Owner: A50. Daily publication state machine (POSTING_AND_OPERATIONS.md
 * "Safe publication algorithm" and "Recovery after uncertainty").
 *
 *   (none) | READY ──claim──▶ CLAIMED ──freeze, ownership re-check──▶ POSTING ──create──▶
 *     created  ─▶ PUBLISHED (canonical PostRecord written in the same transaction)
 *     unknown  ─▶ RECONCILE_REQUIRED (never retried automatically)
 *     failed   ─▶ READY (retryable) | FAILED
 *   RECONCILE_REQUIRED ──read-only scan──▶ PUBLISHED | REMOVED | (stays, attempt counted)
 *   PUBLISHED ──post removed──▶ REMOVED (no automatic recreation)
 *
 * CLAIMED means no create has started for that attempt, so an expired claim
 * may be re-claimed. POSTING means a create may have started, so an expired
 * POSTING lease leads only to reconciliation, never to another create.
 * Every transition is an optimistic transaction conditioned on the state,
 * owner token and attempt ID it read, so a stale owner cannot overwrite a
 * newer resolved state. The owner token is never logged.
 */

/** How long a claim, and then its POSTING marker, belongs to one owner. */
export const PUBLICATION_LEASE_MS = 60_000;
/** Newest app posts inspected per reconciliation (a bounded listing). */
export const RECONCILE_SCAN_LIMIT = 100;
/** Automatic reconciliation stops after this many fruitless scans; a moderator decides. */
export const MAX_RECONCILE_ATTEMPTS = 6;
/** First read-only follow-up after an uncertain create; the watchdog continues after that. */
export const RECONCILE_RETRY_DELAY_MS = 60_000;
/** Declared one-off scheduler task for the follow-up (see the A50 devvit.json additions). */
export const RECONCILE_TASK = 'publication-reconcile';
const DETAIL_MAX = 200;
const TX_ATTEMPTS = 4;

// ---------------------------------------------------------------- transactions

export type TxPlan<T> = { abort: T } | { result: T; writes: (tx: RedisTx) => Promise<void> };
export type TxOutcome<T> =
  | { status: 'committed'; value: T }
  | { status: 'aborted'; value: T }
  | { status: 'conflict' };

/**
 * Optimistic transaction: WATCH `keys`, let `plan` read with the plain port
 * and decide, then MULTI/EXEC its writes. A conflict re-runs the plan. Every
 * early exit (abort or thrown error before EXEC) releases the watch.
 */
export const runTx = async <T>(
  redis: RedisPort,
  keys: string[],
  plan: () => Promise<TxPlan<T>>,
  attempts = TX_ATTEMPTS
): Promise<TxOutcome<T>> => {
  for (let i = 0; i < attempts; i += 1) {
    const tx = await redis.watch(...keys);
    let stage: 'planning' | 'queued' | 'exec' = 'planning';
    try {
      const decision = await plan();
      if ('abort' in decision) {
        await tx.unwatch();
        return { status: 'aborted', value: decision.abort };
      }
      await tx.multi();
      stage = 'queued';
      await decision.writes(tx);
      stage = 'exec';
      if ((await tx.exec()) === 'committed') return { status: 'committed', value: decision.result };
    } catch (error) {
      if (stage !== 'exec') await (stage === 'queued' ? tx.discard() : tx.unwatch()).catch(() => undefined);
      throw error;
    }
  }
  return { status: 'conflict' };
};

// ---------------------------------------------------------------- records

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const parseJson = (raw: string | undefined): unknown => {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

export const bounded = (text: string): string => text.slice(0, DETAIL_MAX);

const STATES: readonly PublicationState[] = [
  'READY',
  'CLAIMED',
  'POSTING',
  'PUBLISHED',
  'RECONCILE_REQUIRED',
  'REMOVED',
  'FAILED',
];

export const parsePublication = (raw: string | undefined): PublicationRecord | null => {
  const value = parseJson(raw);
  if (
    !isObj(value) ||
    !isDayKey(value.dayKey) ||
    !STATES.includes(value.state as PublicationState) ||
    !Array.isArray(value.duplicates) ||
    typeof value.reconcileAttempts !== 'number'
  ) {
    return null;
  }
  return value as PublicationRecord;
};

export type LoadedPublication = { record: PublicationRecord | null; malformed: boolean };

export const loadPublication = async (deps: Deps, dayKey: DayKey): Promise<LoadedPublication> => {
  const raw = await deps.redis.get(Keys.publish(dayKey));
  if (raw === undefined) return { record: null, malformed: false };
  const record = parsePublication(raw);
  return { record, malformed: record === null };
};

export const parseSettings = (raw: string | undefined): Settings | null => {
  const value = parseJson(raw);
  if (
    !isObj(value) ||
    value.schemaVersion !== 1 ||
    typeof value.publishingEnabled !== 'boolean' ||
    !(value.launchDay === null || isDayKey(value.launchDay)) ||
    !Number.isSafeInteger(value.initializedAt)
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    publishingEnabled: value.publishingEnabled,
    launchDay: value.launchDay,
    initializedAt: value.initializedAt as number,
  };
};

/** Settings as the publisher sees them; anything missing or unreadable means "do not post automatically". */
export type EffectiveSettings = {
  publishingEnabled: boolean;
  launchDay: DayKey | null;
  status: 'ok' | 'missing' | 'unreadable';
};

export const readSettings = async (deps: Deps): Promise<EffectiveSettings> => {
  const raw = await deps.redis.get(Keys.settings());
  if (raw === undefined) return { publishingEnabled: false, launchDay: null, status: 'missing' };
  const settings = parseSettings(raw);
  if (!settings) return { publishingEnabled: false, launchDay: null, status: 'unreadable' };
  return { publishingEnabled: settings.publishingEnabled, launchDay: settings.launchDay, status: 'ok' };
};

const parseChallenge = (raw: string | undefined): ChallengeRecord | null => {
  const value = parseJson(raw);
  return isObj(value) && isObj(value.manifest) ? (value as ChallengeRecord) : null;
};

const parseContent = (raw: string | undefined): ContentRecord | null => {
  const value = parseJson(raw);
  return isObj(value) && typeof value.contentHash === 'string' && typeof value.state === 'string'
    ? (value as ContentRecord)
    : null;
};

export const parsePostRecord = (raw: string | undefined): PostRecord | null => {
  const value = parseJson(raw);
  return isObj(value) && typeof value.postId === 'string' && isDayKey(value.dayKey) ? (value as PostRecord) : null;
};

// Absolute retention deadlines, all governed by the day's close (D-011): a
// rewrite sets the same deadline, so retention is never extended.
const closesAt = (dayKey: DayKey): number => dayWindow(dayKey).closesAt;
export const publishExpiry = (dayKey: DayKey): number => closesAt(dayKey) + Retention.publishMs;
export const challengeExpiry = (dayKey: DayKey): number => closesAt(dayKey) + Retention.challengeAfterCloseMs;
export const postExpiry = (dayKey: DayKey): number => closesAt(dayKey) + Retention.postAfterCloseMs;
export const contentExpiry = (dayKey: DayKey): number => closesAt(dayKey) + Retention.contentMs;

/** Writes a JSON record with an absolute expiry and indexes it for cleanup. */
export const putJson = async (tx: RedisTx, key: string, value: unknown, expireAtMs: number): Promise<void> => {
  await tx.set(key, JSON.stringify(value), { expireAtMs });
  await tx.zAdd(Keys.expiryIndex(), { member: key, score: expireAtMs });
};

const putPublication = (tx: RedisTx, record: PublicationRecord): Promise<void> =>
  putJson(tx, Keys.publish(record.dayKey), record, publishExpiry(record.dayKey));

const putPost = (tx: RedisTx, record: PostRecord): Promise<void> =>
  putJson(tx, Keys.post(record.postId), record, postExpiry(record.dayKey));

const emptyRecord = (dayKey: DayKey, now: number): PublicationRecord => ({
  dayKey,
  challengeId: null,
  contentHash: null,
  state: 'READY',
  attemptId: null,
  owner: null,
  leaseExpiresAt: null,
  lastTransitionAt: now,
  postId: null,
  duplicates: [],
  reconcileAttempts: 0,
  error: null,
});

export const leaseLive = (record: PublicationRecord, now: number): boolean =>
  record.leaseExpiresAt !== null && now < record.leaseExpiresAt;

// ---------------------------------------------------------------- audit

export type AuditInput = { actor: string; action: string; dayKey: DayKey | null; reason: string; detail: string };

export const buildAudit = (deps: Deps, input: AuditInput): AuditRecord => ({
  id: deps.ids.randomId(),
  at: deps.clock.now(),
  actor: input.actor,
  action: input.action,
  dayKey: input.dayKey,
  reason: bounded(input.reason),
  detail: bounded(input.detail),
});

/** Queues a bounded moderator-action record (90-day retention) inside a transaction. */
export const queueAudit = async (tx: RedisTx, record: AuditRecord): Promise<void> => {
  await putJson(tx, Keys.audit(record.id), record, record.at + Retention.auditMs);
  await tx.zAdd(Keys.auditIndex(), { member: record.id, score: record.at });
};

export const recordAudit = async (deps: Deps, input: AuditInput): Promise<AuditRecord> => {
  const record = buildAudit(deps, input);
  const outcome = await runTx(deps.redis, [Keys.audit(record.id)], async () => ({
    result: record,
    writes: (tx) => queueAudit(tx, record),
  }));
  if (outcome.status !== 'committed') throw new Error('audit write conflicted');
  return record;
};

// ---------------------------------------------------------------- post content

export const formatDailyNumber = (n: number): string => String(n).padStart(3, '0');

/** e.g. "Beaver Breakaway — Daily #024: Fork in the River". */
export const dailyPostTitle = (manifest: DailyManifest): string =>
  `Beaver Breakaway — Daily #${formatDailyNumber(manifest.dailyNumber)}: ${manifest.title}`;

/** Shown where the interactive post cannot render: names the game and how to open it. */
export const dailyPostText = (manifest: DailyManifest): string =>
  [
    dailyPostTitle(manifest),
    '',
    manifest.description,
    '',
    'Beaver Breakaway is an interactive daily game post: a 60-second round to collect logs, ' +
      'build bridges and bank your haul at the lodge. Everyone here plays the same map today.',
    'Open this post in the Reddit app or on reddit.com in an up-to-date web browser to play.',
  ].join('\n');

// ---------------------------------------------------------------- results

export type ModeratorActor = { kind: 'moderator'; userId: string };
/** Who asked. Scheduled actors obey the publishing switch; a moderator's explicit action does not. */
export type Actor = { kind: 'cron' } | { kind: 'watchdog' } | ModeratorActor;

export type PublishStatus =
  /** This call created the post and recorded it as canonical. */
  | 'published'
  /** A canonical post was already recorded; no Reddit write. */
  | 'existing'
  /** Reconciliation or a moderator recorded an existing post as canonical. */
  | 'adopted'
  /** Automatic posting is off (or not configured) for a scheduled actor. */
  | 'disabled'
  /** No approved content for the day; nothing is fabricated. */
  | 'no-content'
  /** Pre-publication validation failed; no external write happened. */
  | 'invalid-content'
  /** The day is not open now (before its 00:00 UTC or at/after its close). */
  | 'not-today'
  /** Another owner holds a live claim. */
  | 'busy'
  /** The create outcome is uncertain; only read-only reconciliation follows. */
  | 'reconcile-required'
  /** The canonical post was removed; automatic recreation is stopped. */
  | 'removed'
  /** Definitely not created and not automatically retried. */
  | 'failed'
  /** Definitely not created; the next ensure may try again. */
  | 'retryable'
  /** This call lost ownership before it could create. */
  | 'superseded'
  /** A moderator action that is not allowed in the current state. */
  | 'refused';

export type PublishResult = {
  dayKey: DayKey;
  status: PublishStatus;
  state: PublicationState | null;
  postId: string | null;
  attemptId: string | null;
  /** Categorized reason; never tokens, identities or bodies. */
  detail: string | null;
  /** True when this call invoked the Reddit create. */
  created: boolean;
  duplicates: string[];
};

const resultOf = (
  dayKey: DayKey,
  status: PublishStatus,
  record: PublicationRecord | null,
  detail: string | null = null,
  created = false
): PublishResult => ({
  dayKey,
  status,
  state: record?.state ?? null,
  postId: record?.postId ?? null,
  attemptId: record?.attemptId ?? null,
  detail: detail ?? record?.error ?? null,
  created,
  duplicates: record?.duplicates ?? [],
});

/** What a caller that did not get to act should report for a record it observed. */
const observed = (dayKey: DayKey, record: PublicationRecord | null, now: number): PublishResult => {
  if (!record) return resultOf(dayKey, 'superseded', null, 'NO_RECORD');
  switch (record.state) {
    case 'PUBLISHED':
      return resultOf(dayKey, 'existing', record);
    case 'REMOVED':
      return resultOf(dayKey, 'removed', record);
    case 'RECONCILE_REQUIRED':
      return resultOf(dayKey, 'reconcile-required', record);
    case 'FAILED':
      return resultOf(dayKey, 'failed', record);
    case 'CLAIMED':
    case 'POSTING':
      return resultOf(dayKey, leaseLive(record, now) ? 'busy' : 'superseded', record);
    case 'READY':
      return resultOf(dayKey, 'superseded', record);
  }
};

const LOG_LEVEL: Readonly<Record<PublishStatus, LogEvent['status']>> = {
  published: 'ok',
  existing: 'ok',
  adopted: 'ok',
  disabled: 'ok',
  busy: 'ok',
  'not-today': 'warn',
  'no-content': 'warn',
  'invalid-content': 'warn',
  'reconcile-required': 'warn',
  removed: 'warn',
  retryable: 'warn',
  superseded: 'warn',
  refused: 'warn',
  failed: 'error',
};

/** One structured event per service call: day, attempt, outcome category and duration only. */
const logResult = (deps: Deps, action: string, result: PublishResult, startedAt: number): void => {
  deps.log.event({
    action: `${action}.${result.status}`,
    status: LOG_LEVEL[result.status],
    dayKey: result.dayKey,
    ...(result.attemptId ? { publicationId: result.attemptId } : {}),
    durationMs: deps.clock.now() - startedAt,
    ...(result.detail ? { error: result.detail } : {}),
  });
};

const errorText = (error: unknown): string =>
  bounded(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error');

const unique = (ids: readonly string[]): string[] => [...new Set(ids)];

// ---------------------------------------------------------------- content gate

type Source =
  | { kind: 'none'; detail: string }
  | { kind: 'invalid'; detail: string; permanent: boolean }
  | { kind: 'ok'; manifest: DailyManifest; frozen: boolean };

/**
 * The day's challenge. A frozen day always uses its frozen manifest (it never
 * changes again, including for a moderator-authorized replacement). Otherwise
 * the queue's content for the day must be APPROVED under exactly that hash
 * and pass the structural manifest checks.
 */
const loadSource = async (deps: Deps, dayKey: DayKey, launchDay: DayKey | null): Promise<Source> => {
  const frozenId = await deps.redis.hGet(Keys.dayChallenge(), dayKey);
  if (frozenId !== undefined) {
    const challenge = parseChallenge(await deps.redis.get(Keys.challenge(frozenId)));
    if (!challenge) return { kind: 'invalid', detail: 'FROZEN_CHALLENGE_MISSING', permanent: true };
    const parsed = parseManifest(challenge.manifest);
    if (!parsed.ok || parsed.value.dayKey !== dayKey || parsed.value.challengeId !== frozenId) {
      return { kind: 'invalid', detail: 'FROZEN_CHALLENGE_INVALID', permanent: true };
    }
    if (challenge.voided) return { kind: 'invalid', detail: 'CHALLENGE_VOIDED', permanent: true };
    return { kind: 'ok', manifest: parsed.value, frozen: true };
  }
  const hash = await deps.redis.hGet(Keys.queue(), dayKey);
  if (hash === undefined) return { kind: 'none', detail: 'NO_APPROVED_CONTENT' };
  const content = parseContent(await deps.redis.get(Keys.content(hash)));
  if (!content) return { kind: 'invalid', detail: 'CONTENT_MISSING', permanent: false };
  if (content.contentHash !== hash) return { kind: 'invalid', detail: 'CONTENT_HASH_MISMATCH', permanent: false };
  if (content.state === 'DRAFT' || content.state === 'VALIDATED') return { kind: 'none', detail: 'CONTENT_NOT_APPROVED' };
  if (content.state !== 'APPROVED') return { kind: 'invalid', detail: 'CONTENT_FROZEN_WITHOUT_DAY', permanent: true };
  const parsed = parseManifest(content.manifest);
  if (!parsed.ok) return { kind: 'invalid', detail: 'MANIFEST_INVALID', permanent: false };
  const manifest = parsed.value;
  if (manifest.contentHash !== hash) return { kind: 'invalid', detail: 'CONTENT_HASH_MISMATCH', permanent: false };
  if (manifest.dayKey !== dayKey) return { kind: 'invalid', detail: 'MANIFEST_DAY_MISMATCH', permanent: false };
  if (content.report && (!content.report.ok || content.report.contentHash !== hash)) {
    return { kind: 'invalid', detail: 'VALIDATION_REPORT_NOT_OK', permanent: false };
  }
  if (launchDay !== null && dailyNumber(launchDay, dayKey) !== manifest.dailyNumber) {
    return { kind: 'invalid', detail: 'DAILY_NUMBER_MISMATCH', permanent: false };
  }
  const existing = parseChallenge(await deps.redis.get(Keys.challenge(manifest.challengeId)));
  if (existing && existing.manifest.contentHash !== hash) {
    return { kind: 'invalid', detail: 'CHALLENGE_ID_IN_USE', permanent: false };
  }
  return { kind: 'ok', manifest, frozen: false };
};

/**
 * Records a pre-publication validation failure. Nothing external happens.
 * A fixable problem leaves the day READY (the next ensure re-validates); a
 * permanent one is FAILED. Only an idle record is touched, and an unchanged
 * error is not rewritten on every watchdog pass.
 */
const markInvalid = async (
  deps: Deps,
  dayKey: DayKey,
  detail: string,
  permanent: boolean
): Promise<PublishResult> => {
  const state: PublicationState = permanent ? 'FAILED' : 'READY';
  const outcome = await runTx<PublicationRecord | null>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const { record, malformed } = await loadPublication(deps, dayKey);
    const idle =
      record === null ||
      record.state === 'READY' ||
      record.state === 'FAILED' ||
      (record.state === 'CLAIMED' && !leaseLive(record, now));
    if (malformed || !idle || (record?.state === state && record.error === detail)) return { abort: record };
    const next: PublicationRecord = {
      ...(record ?? emptyRecord(dayKey, now)),
      state,
      owner: null,
      leaseExpiresAt: null,
      lastTransitionAt: now,
      error: detail,
    };
    return { result: next, writes: (tx) => putPublication(tx, next) };
  });
  return resultOf(dayKey, 'invalid-content', outcome.status === 'conflict' ? null : outcome.value, detail);
};

// ---------------------------------------------------------------- claim, freeze, post

type Mode = 'ensure' | 'retry';

type Claim = {
  owner: string;
  attemptId: string;
  manifest: DailyManifest;
  mode: Mode;
  /** The record this claim replaced; a failed moderator retry restores it. */
  previous: PublicationRecord | null;
};

const ownedBy = (record: PublicationRecord | null, claim: Claim): record is PublicationRecord =>
  record !== null && record.owner === claim.owner && record.attemptId === claim.attemptId;

/** Which records a new claim may replace. */
const claimable =
  (mode: Mode, actor: Actor) =>
  (record: PublicationRecord | null, now: number): boolean => {
    if (!record) return true;
    const live = leaseLive(record, now);
    switch (record.state) {
      case 'READY':
        return true;
      case 'CLAIMED':
        // A claim that never reached POSTING never called Reddit.
        return !live;
      case 'FAILED':
        // Definitely not created; only a moderator restarts it.
        return actor.kind === 'moderator';
      case 'POSTING':
        return mode === 'retry' && !live;
      case 'RECONCILE_REQUIRED':
      case 'REMOVED':
        // Only an explicit moderator retry-create (possible duplicate / replacement).
        return mode === 'retry';
      case 'PUBLISHED':
        return false;
    }
  };

const claim = async (
  deps: Deps,
  dayKey: DayKey,
  manifest: DailyManifest,
  mode: Mode,
  actor: Actor
): Promise<{ claim: Claim } | { result: PublishResult }> => {
  const owner = deps.ids.randomId();
  const attemptId = deps.ids.randomId();
  const allow = claimable(mode, actor);
  const outcome = await runTx<{ record: PublicationRecord | null; next: PublicationRecord | null }>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const { record, malformed } = await loadPublication(deps, dayKey);
    if (malformed || !allow(record, now)) return { abort: { record, next: null } };
    const base = record ?? emptyRecord(dayKey, now);
    // A replacement keeps the removed post on the day's record as a non-canonical post.
    const duplicates =
      record?.state === 'REMOVED' && record.postId ? unique([...base.duplicates, record.postId]).sort() : base.duplicates;
    const next: PublicationRecord = {
      ...base,
      challengeId: manifest.challengeId,
      contentHash: manifest.contentHash,
      state: 'CLAIMED',
      attemptId,
      owner,
      leaseExpiresAt: now + PUBLICATION_LEASE_MS,
      lastTransitionAt: now,
      postId: null,
      duplicates,
      reconcileAttempts: 0,
      error: null,
    };
    return { result: { record, next }, writes: (tx) => putPublication(tx, next) };
  });
  if (outcome.status === 'committed') {
    return { claim: { owner, attemptId, manifest, mode, previous: outcome.value.record } };
  }
  if (outcome.status === 'conflict') return { result: resultOf(dayKey, 'busy', null, 'CLAIM_CONTENDED') };
  return { result: observed(dayKey, outcome.value.record, deps.clock.now()) };
};

/**
 * Freezes the exact approved manifest before any external write: the
 * ChallengeRecord, the day index and the content state, conditioned on still
 * owning a live claim. Returns null when frozen, else the reason.
 */
const freeze = async (deps: Deps, dayKey: DayKey, owned: Claim): Promise<string | null> => {
  const m = owned.manifest;
  const keys = [Keys.publish(dayKey), Keys.challenge(m.challengeId), Keys.content(m.contentHash), Keys.queue()];
  const outcome = await runTx<string | null>(deps.redis, keys, async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!ownedBy(record, owned) || record.state !== 'CLAIMED' || !leaseLive(record, now)) {
      return { abort: 'SUPERSEDED' };
    }
    const frozenId = await deps.redis.hGet(Keys.dayChallenge(), dayKey);
    if (frozenId !== undefined && frozenId !== m.challengeId) return { abort: 'DAY_FROZEN_TO_ANOTHER_CHALLENGE' };
    const existing = parseChallenge(await deps.redis.get(Keys.challenge(m.challengeId)));
    if (frozenId !== undefined && !existing) return { abort: 'FROZEN_CHALLENGE_MISSING' };
    if (existing && existing.manifest.contentHash !== m.contentHash) return { abort: 'CHALLENGE_ID_IN_USE' };
    if (existing?.voided) return { abort: 'CHALLENGE_VOIDED' };
    let content: ContentRecord | null = null;
    if (frozenId === undefined) {
      // Not frozen yet: the queue must still name exactly this approved hash.
      if ((await deps.redis.hGet(Keys.queue(), dayKey)) !== m.contentHash) return { abort: 'QUEUE_CHANGED' };
      content = parseContent(await deps.redis.get(Keys.content(m.contentHash)));
      if (!content || content.contentHash !== m.contentHash || content.state !== 'APPROVED') {
        return { abort: 'CONTENT_NOT_APPROVED' };
      }
    }
    if (existing && frozenId !== undefined) return { abort: null };
    return {
      result: null,
      writes: async (tx) => {
        if (!existing) {
          const challenge: ChallengeRecord = { manifest: m, frozenAt: now, voided: null };
          await putJson(tx, Keys.challenge(m.challengeId), challenge, challengeExpiry(dayKey));
        }
        if (frozenId === undefined) await tx.hSet(Keys.dayChallenge(), { [dayKey]: m.challengeId });
        if (content) {
          const frozen: ContentRecord = { ...content, state: 'FROZEN' };
          await putJson(tx, Keys.content(m.contentHash), frozen, contentExpiry(dayKey));
        }
      },
    };
  });
  if (outcome.status === 'conflict') return 'FREEZE_CONTENDED';
  return outcome.value;
};

/**
 * The ownership re-check immediately before the external write: atomically
 * moves our live CLAIMED record to POSTING (the persisted "create may start"
 * marker). Returns null when we may call Reddit, else the reason.
 */
const beginPosting = async (deps: Deps, dayKey: DayKey, owned: Claim): Promise<string | null> => {
  const outcome = await runTx<string | null>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!ownedBy(record, owned) || record.state !== 'CLAIMED') return { abort: 'SUPERSEDED' };
    if (!leaseLive(record, now)) return { abort: 'LEASE_EXPIRED_BEFORE_CREATE' };
    if (now >= closesAt(dayKey)) return { abort: 'DAY_CLOSED_BEFORE_CREATE' };
    const next: PublicationRecord = {
      ...record,
      state: 'POSTING',
      lastTransitionAt: now,
      leaseExpiresAt: now + PUBLICATION_LEASE_MS,
    };
    return { result: null, writes: (tx) => putPublication(tx, next) };
  });
  if (outcome.status === 'conflict') return 'POSTING_CONTENDED';
  return outcome.value;
};

/**
 * Ends an attempt that definitely created nothing. A moderator retry restores
 * the record it replaced (so automation never inherits a duplicate-risk or
 * replacement authorization); otherwise the day becomes READY or FAILED.
 * A no-op once ownership has moved on.
 */
const release = async (
  deps: Deps,
  dayKey: DayKey,
  owned: Claim,
  from: readonly PublicationState[],
  detail: string,
  fallback: 'READY' | 'FAILED'
): Promise<PublicationRecord | null> => {
  const outcome = await runTx<PublicationRecord | null>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!ownedBy(record, owned) || !from.includes(record.state)) return { abort: record };
    const next: PublicationRecord =
      owned.mode === 'retry' && owned.previous
        ? { ...owned.previous, lastTransitionAt: now, error: bounded(`RETRY_NOT_CREATED: ${detail}`) }
        : { ...record, state: fallback, owner: null, leaseExpiresAt: null, lastTransitionAt: now, error: bounded(detail) };
    return { result: next, writes: (tx) => putPublication(tx, next) };
  });
  return outcome.status === 'conflict' ? null : outcome.value;
};

const PERMANENT_FREEZE_FAILURES = new Set([
  'DAY_FROZEN_TO_ANOTHER_CHALLENGE',
  'FROZEN_CHALLENGE_MISSING',
  'CHALLENGE_ID_IN_USE',
  'CHALLENGE_VOIDED',
]);

const afterRelease = (
  dayKey: DayKey,
  record: PublicationRecord | null,
  detail: string,
  invalid: boolean,
  now: number
): PublishResult => {
  if (!record) return resultOf(dayKey, 'busy', null, detail);
  if (invalid && (record.state === 'READY' || record.state === 'FAILED')) {
    return resultOf(dayKey, 'invalid-content', record, detail);
  }
  if (record.state === 'READY') return resultOf(dayKey, 'retryable', record, record.error ?? detail);
  return observed(dayKey, record, now);
};

const createPost = async (deps: Deps, manifest: DailyManifest): Promise<CreatePostOutcome> => {
  try {
    return await deps.reddit.submitDailyPost({
      title: dailyPostTitle(manifest),
      postData: postDataFor(manifest),
      textFallback: dailyPostText(manifest),
    });
  } catch (error) {
    // Once the call has started, a throw cannot prove that nothing was created.
    return { kind: 'unknown', message: errorText(error) };
  }
};

const scheduleFollowUp = async (deps: Deps, dayKey: DayKey): Promise<void> => {
  try {
    await deps.scheduler.runOnce(RECONCILE_TASK, deps.clock.now() + RECONCILE_RETRY_DELAY_MS, { dayKey });
  } catch (error) {
    // The watchdog still reconciles every five minutes.
    deps.log.event({ action: 'publication.follow-up', status: 'warn', dayKey, error: `SCHEDULE_FAILED: ${errorText(error)}` });
  }
};

/** POSTING (ours) -> RECONCILE_REQUIRED. The create outcome is unknown; never retry it blindly. */
const markUncertain = async (
  deps: Deps,
  dayKey: DayKey,
  owned: Claim,
  detail: string
): Promise<PublicationRecord | null> => {
  const outcome = await runTx<PublicationRecord | null>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!ownedBy(record, owned) || record.state !== 'POSTING') return { abort: record };
    const next: PublicationRecord = {
      ...record,
      state: 'RECONCILE_REQUIRED',
      owner: null,
      leaseExpiresAt: null,
      lastTransitionAt: now,
      reconcileAttempts: 0,
      error: bounded(detail),
    };
    return { result: next, writes: (tx) => putPublication(tx, next) };
  });
  return outcome.status === 'conflict' ? null : outcome.value;
};

const postRecordOf = (
  data: NonNullable<AppPost['postData']>,
  postId: string,
  canonical: boolean,
  removedAt: number | null
): PostRecord => ({
  postId,
  dayKey: data.dayKey,
  challengeId: data.challengeId,
  contentHash: data.contentHash,
  rulesVersion: data.rulesVersion,
  canonical,
  removedAt,
});

const readPostRecords = async (deps: Deps, postIds: readonly string[]): Promise<Map<string, PostRecord>> => {
  const ids = unique(postIds);
  if (ids.length === 0) return new Map();
  const raws = await deps.redis.mGet(ids.map((id) => Keys.post(id)));
  const found = new Map<string, PostRecord>();
  ids.forEach((id, i) => {
    const record = parsePostRecord(raws[i]);
    if (record) found.set(id, record);
  });
  return found;
};

/** Marks posts as non-canonical for their day, keeping any removal already recorded. */
const demote = async (
  tx: RedisTx,
  postIds: readonly string[],
  posts: ReadonlyMap<string, AppPost>,
  known: ReadonlyMap<string, PostRecord>,
  now: number
): Promise<void> => {
  for (const postId of postIds) {
    const existing = known.get(postId);
    const post = posts.get(postId);
    const removedAt = existing?.removedAt ?? (post?.removed ? now : null);
    if (existing) {
      if (existing.canonical || existing.removedAt !== removedAt) {
        await putPost(tx, { ...existing, canonical: false, removedAt });
      }
    } else if (post?.postData) {
      await putPost(tx, postRecordOf(post.postData, postId, false, removedAt));
    }
  }
};

/** created: POSTING (ours) -> PUBLISHED with the canonical PostRecord, in one transaction. */
const recordCreated = async (deps: Deps, dayKey: DayKey, owned: Claim, postId: string, actor: Actor): Promise<PublishResult> => {
  const data = postDataFor(owned.manifest);
  let outcome: TxOutcome<PublicationRecord | null>;
  try {
    outcome = await runTx<PublicationRecord | null>(deps.redis, [Keys.publish(dayKey), Keys.post(postId)], async () => {
      const now = deps.clock.now();
      const record = (await loadPublication(deps, dayKey)).record;
      if (!ownedBy(record, owned) || record.state !== 'POSTING') return { abort: record };
      const known = await readPostRecords(deps, record.duplicates);
      const next: PublicationRecord = {
        ...record,
        state: 'PUBLISHED',
        postId,
        owner: null,
        leaseExpiresAt: null,
        lastTransitionAt: now,
        reconcileAttempts: 0,
        error: null,
      };
      return {
        result: next,
        writes: async (tx) => {
          await putPost(tx, postRecordOf(data, postId, true, null));
          await demote(tx, record.duplicates, new Map(), known, now);
          await putPublication(tx, next);
        },
      };
    });
  } catch (error) {
    // The post exists but its canonical record could not be written (P05).
    // Leave it to read-only reconciliation; never create again.
    deps.log.event({
      action: 'publication.record-after-create',
      status: 'error',
      dayKey,
      publicationId: owned.attemptId,
      error: bounded(`RECORD_FAILED_AFTER_CREATE post=${postId} ${errorText(error)}`),
    });
    const after = await markUncertain(deps, dayKey, owned, 'RECORD_FAILED_AFTER_CREATE').catch(() => null);
    await scheduleFollowUp(deps, dayKey);
    return resultOf(dayKey, 'reconcile-required', after, 'RECORD_FAILED_AFTER_CREATE', true);
  }
  if (outcome.status === 'committed') return resultOf(dayKey, 'published', outcome.value, null, true);
  // Ownership moved on while Reddit created the post: reconcile the returned
  // ID instead of discarding it and recreating.
  const found = await deps.reddit.getPost(postId).catch(() => null);
  const post: AppPost = {
    postId,
    createdAtMs: found?.createdAtMs ?? deps.clock.now(),
    title: dailyPostTitle(owned.manifest),
    postData: data,
    removed: found?.removed ?? false,
  };
  try {
    return { ...(await reconcileInner(deps, dayKey, actor, [post])), created: true };
  } catch (error) {
    deps.log.event({
      action: 'publication.record-after-create',
      status: 'error',
      dayKey,
      publicationId: owned.attemptId,
      error: bounded(`RECONCILE_AFTER_CREATE_FAILED post=${postId} ${errorText(error)}`),
    });
    return resultOf(dayKey, 'reconcile-required', null, 'RECONCILE_AFTER_CREATE_FAILED', true);
  }
};

const recordUnknown = async (deps: Deps, dayKey: DayKey, owned: Claim, message: string): Promise<PublishResult> => {
  const detail = bounded(`CREATE_UNKNOWN: ${message}`);
  const after = await markUncertain(deps, dayKey, owned, detail).catch(() => null);
  await scheduleFollowUp(deps, dayKey);
  if (after && after.state !== 'RECONCILE_REQUIRED') return { ...observed(dayKey, after, deps.clock.now()), created: true };
  return resultOf(dayKey, 'reconcile-required', after, detail, true);
};

const recordFailed = async (
  deps: Deps,
  dayKey: DayKey,
  owned: Claim,
  failure: { retryable: boolean; message: string }
): Promise<PublishResult> => {
  const detail = bounded(`CREATE_FAILED: ${failure.message}`);
  const after = await release(deps, dayKey, owned, ['POSTING'], detail, failure.retryable ? 'READY' : 'FAILED');
  const result = afterRelease(dayKey, after, detail, false, deps.clock.now());
  return { ...result, created: true };
};

/** Claim, freeze, re-check ownership, create, record. The only path that calls Reddit. */
const attemptCreate = async (
  deps: Deps,
  dayKey: DayKey,
  actor: Actor,
  launchDay: DayKey | null,
  mode: Mode
): Promise<PublishResult> => {
  const source = await loadSource(deps, dayKey, launchDay);
  if (source.kind === 'none') return resultOf(dayKey, 'no-content', null, source.detail);
  if (source.kind === 'invalid') {
    if (mode === 'retry') return resultOf(dayKey, 'invalid-content', null, source.detail);
    return markInvalid(deps, dayKey, source.detail, source.permanent);
  }
  const claimed = await claim(deps, dayKey, source.manifest, mode, actor);
  if ('result' in claimed) return claimed.result;
  const owned = claimed.claim;
  deps.log.event({ action: 'publication.claimed', status: 'ok', dayKey, contentHash: owned.manifest.contentHash, publicationId: owned.attemptId });

  const frozen = await freeze(deps, dayKey, owned);
  if (frozen !== null) {
    if (frozen === 'SUPERSEDED') return observed(dayKey, (await loadPublication(deps, dayKey)).record, deps.clock.now());
    const permanent = PERMANENT_FREEZE_FAILURES.has(frozen);
    const after = await release(deps, dayKey, owned, ['CLAIMED'], frozen, permanent ? 'FAILED' : 'READY');
    return afterRelease(dayKey, after, frozen, true, deps.clock.now());
  }

  const blocked = await beginPosting(deps, dayKey, owned);
  if (blocked !== null) {
    if (blocked === 'SUPERSEDED') return observed(dayKey, (await loadPublication(deps, dayKey)).record, deps.clock.now());
    const after = await release(deps, dayKey, owned, ['CLAIMED'], blocked, 'READY');
    return afterRelease(dayKey, after, blocked, false, deps.clock.now());
  }

  const outcome = await createPost(deps, owned.manifest);
  switch (outcome.kind) {
    case 'created':
      return recordCreated(deps, dayKey, owned, outcome.postId, actor);
    case 'unknown':
      return recordUnknown(deps, dayKey, owned, outcome.message);
    case 'failed':
      return recordFailed(deps, dayKey, owned, outcome);
  }
};

// ---------------------------------------------------------------- reconciliation

type PostRef = { dayKey: DayKey; challengeId: string | null; contentHash: string | null };

/** A post belongs to a day's publication when its post data names the same challenge and hash. */
export const matchesPublication = (post: AppPost, ref: PostRef): boolean =>
  post.postData !== null &&
  post.postData.challengeId === ref.challengeId &&
  post.postData.contentHash === ref.contentHash &&
  post.postData.dayKey === ref.dayKey;

/** Deterministic order: oldest creation first, then post ID. */
export const byCreation = (a: AppPost, b: AppPost): number =>
  a.createdAtMs - b.createdAtMs || (a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0);

/** The canonical choice among matching posts: the oldest live one; never a removed post. */
export const chooseCanonical = (posts: readonly AppPost[]): { canonical: AppPost | null; others: AppPost[] } => {
  const live = posts.filter((post) => !post.removed).sort(byCreation);
  const canonical = live[0] ?? null;
  return { canonical, others: [...posts].filter((post) => post !== canonical).sort(byCreation) };
};

const findMatchingPosts = async (deps: Deps, record: PublicationRecord, extra: readonly AppPost[]): Promise<AppPost[]> => {
  const found = new Map<string, AppPost>();
  for (const post of await deps.reddit.listRecentAppPosts(RECONCILE_SCAN_LIMIT)) {
    if (matchesPublication(post, record)) found.set(post.postId, post);
  }
  for (const post of extra) if (!found.has(post.postId)) found.set(post.postId, post);
  // Posts already tied to this day are read directly; the listing is bounded.
  for (const postId of [record.postId, ...record.duplicates]) {
    if (postId === null || found.has(postId)) continue;
    const post = await deps.reddit.getPost(postId);
    if (post && matchesPublication(post, record)) found.set(postId, post);
  }
  return [...found.values()];
};

/** POSTING whose lease expired -> RECONCILE_REQUIRED (the create may have happened). */
const expireToUncertain = async (deps: Deps, dayKey: DayKey, seen: PublicationRecord): Promise<PublicationRecord | null> => {
  const outcome = await runTx<PublicationRecord | null>(deps.redis, [Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!record || record.state !== 'POSTING' || record.attemptId !== seen.attemptId || leaseLive(record, now)) {
      return { abort: record };
    }
    const next: PublicationRecord = {
      ...record,
      state: 'RECONCILE_REQUIRED',
      owner: null,
      leaseExpiresAt: null,
      lastTransitionAt: now,
      reconcileAttempts: 0,
      error: 'LEASE_EXPIRED_DURING_CREATE',
    };
    return { result: next, writes: (tx) => putPublication(tx, next) };
  });
  if (outcome.status === 'committed') {
    deps.log.event({ action: 'publication.lease-expired', status: 'warn', dayKey, ...(seen.attemptId ? { publicationId: seen.attemptId } : {}) });
  }
  return outcome.status === 'conflict' ? null : outcome.value;
};

type Settled =
  | { kind: 'adopted'; record: PublicationRecord; liveDuplicates: number }
  | { kind: 'removed'; record: PublicationRecord }
  | { kind: 'duplicates'; record: PublicationRecord; fresh: number }
  | { kind: 'not-visible'; record: PublicationRecord }
  | { kind: 'unchanged'; record: PublicationRecord | null };

const duplicateError = (live: number): string | null =>
  live > 0 ? `DUPLICATE_POSTS: ${live} more live post(s) for this challenge; none deleted` : null;

/**
 * Applies what a read-only scan found, conditioned on the record still
 * describing the same challenge. A resolved record (PUBLISHED, REMOVED) never
 * changes its canonical post here; newly seen posts become duplicates.
 */
const settle = async (deps: Deps, dayKey: DayKey, seen: PublicationRecord, posts: AppPost[]): Promise<PublishResult> => {
  const byId = new Map(posts.map((post) => [post.postId, post]));
  const keys = [Keys.publish(dayKey), ...posts.map((post) => Keys.post(post.postId))];
  const outcome = await runTx<Settled>(deps.redis, keys, async () => {
    const now = deps.clock.now();
    const record = (await loadPublication(deps, dayKey)).record;
    if (!record || record.challengeId !== seen.challengeId || record.contentHash !== seen.contentHash) {
      return { abort: { kind: 'unchanged', record } };
    }
    const known = await readPostRecords(deps, [...byId.keys(), ...record.duplicates, ...(record.postId ? [record.postId] : [])]);

    if (record.state === 'PUBLISHED' || record.state === 'REMOVED') {
      const fresh = posts.filter((post) => post.postId !== record.postId && !record.duplicates.includes(post.postId));
      if (fresh.length === 0) return { abort: { kind: 'unchanged', record } };
      const duplicates = unique([...record.duplicates, ...fresh.map((post) => post.postId)]).sort();
      const live = duplicates.filter((id) => byId.get(id)?.removed === false).length;
      const next: PublicationRecord = {
        ...record,
        duplicates,
        error: record.state === 'PUBLISHED' ? duplicateError(live) : record.error,
      };
      return {
        result: { kind: 'duplicates', record: next, fresh: fresh.length },
        writes: async (tx) => {
          await demote(tx, fresh.map((post) => post.postId), byId, known, now);
          await putPublication(tx, next);
        },
      };
    }

    const { canonical, others } = chooseCanonical(posts);
    if (canonical?.postData) {
      const duplicates = unique([...record.duplicates, ...others.map((post) => post.postId)])
        .filter((id) => id !== canonical.postId)
        .sort();
      const liveDuplicates = others.filter((post) => !post.removed).length;
      const next: PublicationRecord = {
        ...record,
        state: 'PUBLISHED',
        postId: canonical.postId,
        duplicates,
        owner: null,
        leaseExpiresAt: null,
        lastTransitionAt: now,
        error: duplicateError(liveDuplicates),
      };
      const data = canonical.postData;
      return {
        result: { kind: 'adopted', record: next, liveDuplicates },
        writes: async (tx) => {
          await putPost(tx, postRecordOf(data, canonical.postId, true, known.get(canonical.postId)?.removedAt ?? null));
          await demote(tx, duplicates, byId, known, now);
          await putPublication(tx, next);
        },
      };
    }

    const [first, ...rest] = [...posts].sort(byCreation);
    if (first?.postData) {
      // Every matching post was already removed by moderators: respect it, never recreate.
      const duplicates = unique([...record.duplicates, ...rest.map((post) => post.postId)])
        .filter((id) => id !== first.postId)
        .sort();
      const next: PublicationRecord = {
        ...record,
        state: 'REMOVED',
        postId: first.postId,
        duplicates,
        owner: null,
        leaseExpiresAt: null,
        lastTransitionAt: now,
        error: 'POST_REMOVED',
      };
      const data = first.postData;
      return {
        result: { kind: 'removed', record: next },
        writes: async (tx) => {
          await putPost(tx, postRecordOf(data, first.postId, true, known.get(first.postId)?.removedAt ?? now));
          await demote(tx, duplicates, byId, known, now);
          await putPublication(tx, next);
        },
      };
    }

    // Nothing visible. Absence from a bounded listing is not proof the create failed.
    if (record.state !== 'RECONCILE_REQUIRED' || record.attemptId !== seen.attemptId) {
      return { abort: { kind: 'unchanged', record } };
    }
    const attempts = record.reconcileAttempts + 1;
    const next: PublicationRecord = {
      ...record,
      reconcileAttempts: attempts,
      error:
        attempts >= MAX_RECONCILE_ATTEMPTS
          ? `MODERATOR_REQUIRED: no matching post visible after ${attempts} checks; adopt a post or authorize retry-create`
          : `NOT_VISIBLE: no matching post among the newest ${RECONCILE_SCAN_LIMIT} (check ${attempts})`,
    };
    return { result: { kind: 'not-visible', record: next }, writes: (tx) => putPublication(tx, next) };
  });

  const now = deps.clock.now();
  if (outcome.status === 'conflict') return resultOf(dayKey, 'busy', null, 'RECONCILE_CONTENDED');
  const settled = outcome.value;
  if (outcome.status === 'aborted') return idleView(dayKey, settled.record, now);
  switch (settled.kind) {
    case 'adopted':
      if (settled.liveDuplicates > 0) {
        deps.log.event({ action: 'publication.duplicates', status: 'warn', dayKey, ...(settled.record.attemptId ? { publicationId: settled.record.attemptId } : {}), error: settled.record.error ?? 'DUPLICATE_POSTS' });
      }
      return resultOf(dayKey, 'adopted', settled.record);
    case 'removed':
      return resultOf(dayKey, 'removed', settled.record);
    case 'duplicates':
      deps.log.event({ action: 'publication.duplicates', status: 'warn', dayKey, error: `DUPLICATE_POSTS: ${settled.fresh} newly seen` });
      return resultOf(dayKey, settled.record.state === 'PUBLISHED' ? 'existing' : 'removed', settled.record);
    case 'not-visible':
    case 'unchanged':
      return resultOf(dayKey, 'reconcile-required', settled.record);
  }
};

/** How reconciliation reports a record it has nothing to do for. */
const idleView = (dayKey: DayKey, record: PublicationRecord | null, now: number): PublishResult => {
  if (!record) return resultOf(dayKey, 'refused', null, 'NOTHING_TO_RECONCILE');
  if (record.state === 'READY' || (record.state === 'CLAIMED' && !leaseLive(record, now))) {
    return resultOf(dayKey, 'refused', record, 'NOT_UNCERTAIN');
  }
  return observed(dayKey, record, now);
};

/**
 * Read-only recovery. `extra` carries posts this server knows were created
 * (a create that returned after ownership moved on); with none, only an
 * uncertain record (RECONCILE_REQUIRED, or POSTING with an expired lease) is
 * scanned. Scheduled actors stop after MAX_RECONCILE_ATTEMPTS fruitless scans.
 */
const reconcileInner = async (deps: Deps, dayKey: DayKey, actor: Actor, extra: AppPost[]): Promise<PublishResult> => {
  const now = deps.clock.now();
  const loaded = await loadPublication(deps, dayKey);
  if (loaded.malformed) return resultOf(dayKey, 'failed', null, 'RECORD_MALFORMED');
  let record = loaded.record;
  if (!record || record.challengeId === null || record.contentHash === null) return idleView(dayKey, record, now);
  if (extra.length === 0) {
    if (record.state === 'POSTING') {
      if (leaseLive(record, now)) return resultOf(dayKey, 'busy', record);
      record = await expireToUncertain(deps, dayKey, record);
      if (!record) return resultOf(dayKey, 'busy', null, 'RECONCILE_CONTENDED');
    }
    if (record.state !== 'RECONCILE_REQUIRED') return idleView(dayKey, record, now);
    if (actor.kind !== 'moderator' && record.reconcileAttempts >= MAX_RECONCILE_ATTEMPTS) {
      return resultOf(dayKey, 'reconcile-required', record);
    }
  }
  let posts: AppPost[];
  try {
    posts = await findMatchingPosts(deps, record, extra);
  } catch (error) {
    return resultOf(dayKey, 'reconcile-required', record, `LISTING_FAILED: ${errorText(error)}`);
  }
  return settle(deps, dayKey, record, posts);
};

/** Needs reconciliation now: RECONCILE_REQUIRED or a POSTING lease that expired. */
export const isUncertain = (record: PublicationRecord | null, now: number): boolean =>
  record !== null &&
  (record.state === 'RECONCILE_REQUIRED' || (record.state === 'POSTING' && !leaseLive(record, now)));

// ---------------------------------------------------------------- entry points

const ensureInner = async (deps: Deps, dayKey: DayKey, actor: Actor): Promise<PublishResult> => {
  if (!isDayKey(dayKey)) return resultOf(dayKey, 'refused', null, 'INVALID_DAY');
  const now = deps.clock.now();
  const window = dayWindow(dayKey);
  // Only the current UTC day can be published, and only for the rest of it.
  if (now < window.opensAt) return resultOf(dayKey, 'not-today', null, 'DAY_NOT_OPEN');
  if (now >= window.closesAt) return resultOf(dayKey, 'not-today', null, 'DAY_CLOSED');

  const settings = await readSettings(deps);
  if (actor.kind !== 'moderator') {
    if (!settings.publishingEnabled) {
      return resultOf(dayKey, 'disabled', null, settings.status === 'ok' ? 'PUBLISHING_DISABLED' : `SETTINGS_${settings.status.toUpperCase()}`);
    }
    if (settings.launchDay === null) return resultOf(dayKey, 'disabled', null, 'LAUNCH_DAY_UNSET');
    if (dayKey < settings.launchDay) return resultOf(dayKey, 'disabled', null, 'BEFORE_LAUNCH_DAY');
  }

  const loaded = await loadPublication(deps, dayKey);
  if (loaded.malformed) return resultOf(dayKey, 'failed', null, 'RECORD_MALFORMED');
  const record = loaded.record;
  if (record) {
    switch (record.state) {
      case 'PUBLISHED':
        // Canonical post already recorded: no Reddit write.
        return resultOf(dayKey, 'existing', record);
      case 'REMOVED':
        // Respect moderation: no automatic recreation.
        return resultOf(dayKey, 'removed', record);
      case 'RECONCILE_REQUIRED':
        return reconcileInner(deps, dayKey, actor, []);
      case 'POSTING':
        if (leaseLive(record, now)) return resultOf(dayKey, 'busy', record);
        return reconcileInner(deps, dayKey, actor, []);
      case 'CLAIMED':
        if (leaseLive(record, now)) return resultOf(dayKey, 'busy', record);
        break;
      case 'FAILED':
        if (actor.kind !== 'moderator') return resultOf(dayKey, 'failed', record);
        break;
      case 'READY':
        break;
    }
  }
  return attemptCreate(deps, dayKey, actor, settings.launchDay, 'ensure');
};

/** Unexpected storage errors before the external write: nothing was created. */
const guarded = async (dayKey: DayKey, run: () => Promise<PublishResult>): Promise<PublishResult> => {
  try {
    return await run();
  } catch (error) {
    return resultOf(dayKey, 'retryable', null, `STORAGE_UNAVAILABLE: ${errorText(error)}`);
  }
};

/**
 * Ensures the day's approved challenge has exactly one canonical post. Safe
 * to call from the daily task, the watchdog and the moderator create-today
 * action at once: one caller owns the attempt, the others return.
 */
export const ensureDailyPublished = async (
  deps: Deps,
  input: { dayKey: DayKey; actor: Actor }
): Promise<PublishResult> => {
  const started = deps.clock.now();
  const result = await guarded(input.dayKey, () => ensureInner(deps, input.dayKey, input.actor));
  logResult(deps, `publication.ensure.${input.actor.kind}`, result, started);
  return result;
};

/** Read-only reconciliation of an uncertain publication (never creates a post). */
export const reconcile = async (
  deps: Deps,
  dayKey: DayKey,
  actor: Actor = { kind: 'watchdog' }
): Promise<PublishResult> => {
  const started = deps.clock.now();
  const result = isDayKey(dayKey)
    ? await guarded(dayKey, () => reconcileInner(deps, dayKey, actor, []))
    : resultOf(dayKey, 'refused', null, 'INVALID_DAY');
  logResult(deps, `publication.reconcile.${actor.kind}`, result, started);
  return result;
};

/**
 * Moderator: record an existing post as the day's canonical post. The post
 * must exist, be live and carry this day's frozen challenge reference. A
 * resolved PUBLISHED day keeps its canonical post.
 */
export const adoptPost = async (
  deps: Deps,
  input: { dayKey: DayKey; postId: string; actor: ModeratorActor }
): Promise<PublishResult> => {
  const started = deps.clock.now();
  const { dayKey, postId, actor } = input;
  const result = await guarded(dayKey, async () => {
    if (!isDayKey(dayKey)) return resultOf(dayKey, 'refused', null, 'INVALID_DAY');
    const loaded = await loadPublication(deps, dayKey);
    if (loaded.malformed) return resultOf(dayKey, 'failed', null, 'RECORD_MALFORMED');
    const seen = loaded.record;
    if (!seen || seen.challengeId === null) return resultOf(dayKey, 'refused', seen, 'NO_PUBLICATION');
    if ((await deps.redis.hGet(Keys.dayChallenge(), dayKey)) !== seen.challengeId) {
      return resultOf(dayKey, 'refused', seen, 'NOT_FROZEN');
    }
    const post = await deps.reddit.getPost(postId);
    if (!post) return resultOf(dayKey, 'refused', seen, 'POST_NOT_FOUND');
    if (post.removed) return resultOf(dayKey, 'refused', seen, 'POST_REMOVED');
    if (!matchesPublication(post, seen) || !post.postData) return resultOf(dayKey, 'refused', seen, 'POST_DOES_NOT_MATCH');
    const data = post.postData;

    const outcome = await runTx<{ record: PublicationRecord | null; refusal: string | null }>(deps.redis, [Keys.publish(dayKey), Keys.post(postId)], async () => {
      const now = deps.clock.now();
      const record = (await loadPublication(deps, dayKey)).record;
      if (!record || record.challengeId !== seen.challengeId || record.contentHash !== seen.contentHash) {
        return { abort: { record, refusal: 'PUBLICATION_CHANGED' } };
      }
      if (record.state === 'PUBLISHED') {
        return { abort: { record, refusal: record.postId === postId ? null : 'ALREADY_PUBLISHED' } };
      }
      if ((record.state === 'CLAIMED' || record.state === 'POSTING') && leaseLive(record, now)) {
        return { abort: { record, refusal: 'BUSY' } };
      }
      const duplicates = unique([...record.duplicates, ...(record.postId ? [record.postId] : [])])
        .filter((id) => id !== postId)
        .sort();
      const known = await readPostRecords(deps, [postId, ...duplicates]);
      const next: PublicationRecord = {
        ...record,
        state: 'PUBLISHED',
        postId,
        duplicates,
        owner: null,
        leaseExpiresAt: null,
        lastTransitionAt: now,
        error: null,
      };
      const audit = buildAudit(deps, {
        actor: actor.userId,
        action: 'publication.adopt',
        dayKey,
        reason: `adopted existing post from ${record.state}`,
        detail: `post=${postId} previous=${record.postId ?? 'none'} attempt=${record.attemptId ?? 'none'}`,
      });
      return {
        result: { record: next, refusal: null },
        writes: async (tx) => {
          await putPost(tx, postRecordOf(data, postId, true, null));
          await demote(tx, duplicates, new Map(), known, now);
          await putPublication(tx, next);
          await queueAudit(tx, audit);
        },
      };
    });
    if (outcome.status === 'conflict') return resultOf(dayKey, 'busy', null, 'ADOPT_CONTENDED');
    const { record, refusal } = outcome.value;
    if (outcome.status === 'committed') return resultOf(dayKey, 'adopted', record);
    if (refusal === null) return resultOf(dayKey, 'existing', record);
    return resultOf(dayKey, refusal === 'BUSY' ? 'busy' : 'refused', record, refusal);
  });
  logResult(deps, 'publication.adopt.moderator', result, started);
  return result;
};

/**
 * Moderator: explicitly create the day's post again. From an uncertain state
 * this may produce a duplicate post, so it first takes one more read-only
 * look and adopts a visible match instead; the decision and its possible
 * duplicate consequence are audited before the create. From REMOVED it is
 * the authorized replacement: the same frozen challenge, a new canonical
 * post, the removed post kept as a non-canonical record. A retry that does
 * not publish restores the state it replaced.
 */
export const retryCreate = async (
  deps: Deps,
  input: { dayKey: DayKey; actor: ModeratorActor }
): Promise<PublishResult> => {
  const started = deps.clock.now();
  const { dayKey, actor } = input;
  const result = await guarded(dayKey, async () => {
    if (!isDayKey(dayKey)) return resultOf(dayKey, 'refused', null, 'INVALID_DAY');
    const window = dayWindow(dayKey);
    const now = deps.clock.now();
    if (now < window.opensAt || now >= window.closesAt) return resultOf(dayKey, 'not-today', null, 'NOT_TODAY');
    const loaded = await loadPublication(deps, dayKey);
    if (loaded.malformed) return resultOf(dayKey, 'failed', null, 'RECORD_MALFORMED');
    let record = loaded.record;
    if (record?.state === 'PUBLISHED') return resultOf(dayKey, 'refused', record, 'ALREADY_PUBLISHED');
    if (record && (record.state === 'CLAIMED' || record.state === 'POSTING') && leaseLive(record, now)) {
      return resultOf(dayKey, 'busy', record);
    }
    if (isUncertain(record, now)) {
      const look = await reconcileInner(deps, dayKey, actor, []);
      if (look.status === 'adopted' || look.status === 'removed' || look.status === 'busy') return look;
      record = (await loadPublication(deps, dayKey)).record;
      if (record?.state === 'PUBLISHED') return resultOf(dayKey, 'existing', record);
    }
    const consequence =
      record?.state === 'RECONCILE_REQUIRED'
        ? `POSSIBLE_DUPLICATE: attempt ${record.attemptId ?? 'unknown'} may already have created a post`
        : record?.state === 'REMOVED'
          ? `REPLACEMENT: canonical post ${record.postId ?? 'unknown'} was removed`
          : `RETRY_FROM_${record?.state ?? 'NONE'}`;
    await recordAudit(deps, {
      actor: actor.userId,
      action: 'publication.retry-create',
      dayKey,
      reason: consequence,
      detail: `state=${record?.state ?? 'none'} attempt=${record?.attemptId ?? 'none'} challenge=${record?.challengeId ?? 'none'}`,
    });
    const settings = await readSettings(deps);
    const attempt = await attemptCreate(deps, dayKey, actor, settings.launchDay, 'retry');
    return attempt.status === 'published' ? { ...attempt, detail: consequence } : attempt;
  });
  logResult(deps, 'publication.retry-create.moderator', result, started);
  return result;
};

// ---------------------------------------------------------------- queue depth

/** Future days (after `today`) whose queue entry is APPROVED content for exactly that day. */
export const approvedFutureDays = async (deps: Deps, today: DayKey): Promise<DayKey[]> => {
  const queue = await deps.redis.hGetAll(Keys.queue());
  const days = Object.keys(queue)
    .filter((day) => isDayKey(day) && day > today)
    .sort()
    .slice(0, 60);
  if (days.length === 0) return [];
  const raws = await deps.redis.mGet(days.map((day) => Keys.content(queue[day] ?? '')));
  return days.filter((day, i) => {
    const content = parseContent(raws[i]);
    return (
      content !== null &&
      content.state === 'APPROVED' &&
      content.contentHash === queue[day] &&
      isObj(content.manifest) &&
      content.manifest.dayKey === day
    );
  });
};
