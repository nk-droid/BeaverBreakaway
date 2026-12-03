import { canonicalHash } from './canonical.ts';
import type { DailyManifest } from './manifest.ts';
import { RULES_V1, isRulesVersion, type RulesVersion } from './rules.ts';
import type { CompetitionState, DayKey } from './time.ts';

/**
 * HTTP contracts (BACKEND_AND_LEADERBOARDS.md). Every route returns either
 * its response type or an ApiError with a non-2xx status. Instants are ISO
 * strings from time.isoOf. Identity never comes from a request body.
 */

// ---------------------------------------------------------------- errors

export const ERROR_CODES = [
  'AUTH_REQUIRED',
  'DAILY_CLOSED',
  'CHALLENGE_UNAVAILABLE',
  'RUN_ACTIVE',
  'RUN_EXPIRED',
  'RUN_TOO_EARLY',
  'RUN_OWNER_MISMATCH',
  'RUN_NOT_FOUND',
  'INPUT_INVALID',
  'VERSION_MISMATCH',
  'SUBMISSION_CONFLICT',
  'VERIFICATION_BUSY',
  'RATE_LIMITED',
  'STORAGE_UNAVAILABLE',
  'MOD_REQUIRED',
  'NOT_FOUND',
  'CONFLICT',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ApiError = {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
};

/** HTTP status for each error code. */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  AUTH_REQUIRED: 401,
  DAILY_CLOSED: 409,
  CHALLENGE_UNAVAILABLE: 404,
  RUN_ACTIVE: 409,
  RUN_EXPIRED: 410,
  RUN_TOO_EARLY: 425,
  RUN_OWNER_MISMATCH: 403,
  RUN_NOT_FOUND: 404,
  INPUT_INVALID: 400,
  VERSION_MISMATCH: 409,
  SUBMISSION_CONFLICT: 409,
  VERIFICATION_BUSY: 503,
  RATE_LIMITED: 429,
  STORAGE_UNAVAILABLE: 503,
  MOD_REQUIRED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
};

export const isApiError = (value: unknown): value is ApiError =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as ApiError).code === 'string' &&
  (ERROR_CODES as readonly string[]).includes((value as ApiError).code) &&
  typeof (value as ApiError).message === 'string' &&
  typeof (value as ApiError).retryable === 'boolean';

// ---------------------------------------------------------------- runs

export type InputFrame = { sample: number; direction: number; build: boolean };

export type RunStartResponse = {
  runId: string;
  challengeId: string;
  contentHash: string;
  rulesVersion: RulesVersion;
  serverNow: string;
  startAt: string;
  finishAt: string;
  submitBy: string;
  inputSamples: 600;
};

export type RunSubmission = {
  runId: string;
  contentHash: string;
  rulesVersion: RulesVersion;
  frames: InputFrame[];
};

export type VerifiedReceipt = {
  runId: string;
  challengeId: string;
  score: number;
  bestHaul: number;
  bridgesBuilt: number;
  spentLogs: number;
  finalStateHash: string;
  inputHash: string;
  acceptedAt: string;
  personalBest: number;
  improved: boolean;
};

export type RunState = 'ISSUED' | 'VERIFYING' | 'ACCEPTED' | 'REJECTED' | 'ABANDONED' | 'EXPIRED';

/** GET /api/runs/:runId (caller only). */
export type RunStatusResponse = {
  runId: string;
  /** The run's own challenge and day (an active run may belong to an older post). */
  challengeId: string;
  dayKey: DayKey;
  state: RunState;
  startAt: string;
  finishAt: string;
  submitBy: string;
  receipt: VerifiedReceipt | null;
  /** Set when REJECTED or EXPIRED. */
  error: ApiError | null;
};

export type AbandonRequest = { runId: string };
export type AbandonResponse = { runId: string; state: RunState };

export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const MAX_SUBMISSION_BYTES = 48 * 1024;
export const INPUT_SAMPLES = 600;
export const IDLE_DIRECTION = 256;

/** Canonical hash of a transcript; equal transcripts always hash equally. */
export const hashInputFrames = (frames: readonly InputFrame[]): string =>
  canonicalHash(frames.map(({ sample, direction, build }) => ({ sample, direction, build })));

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Validates an untrusted submission before any expensive work: byte size,
 * exact keys, versions, and exactly 600 frames numbered 0..599 in order with
 * integer directions 0..256 and boolean build flags.
 */
export const parseRunSubmission = (raw: string): Parsed<RunSubmission> => {
  if (raw.length > MAX_SUBMISSION_BYTES) return { ok: false, message: 'Submission is too large' };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'Submission is not valid JSON' };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, message: 'Submission must be an object' };
  }
  const obj = body as Record<string, unknown>;
  if (Object.keys(obj).sort().join(',') !== 'contentHash,frames,rulesVersion,runId') {
    return { ok: false, message: 'Submission has missing or unknown fields' };
  }
  if (typeof obj.runId !== 'string' || !RUN_ID_PATTERN.test(obj.runId)) {
    return { ok: false, message: 'Invalid run ID' };
  }
  if (typeof obj.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(obj.contentHash)) {
    return { ok: false, message: 'Invalid content hash' };
  }
  if (!isRulesVersion(obj.rulesVersion)) return { ok: false, message: 'Unsupported rules version' };
  if (!Array.isArray(obj.frames) || obj.frames.length !== INPUT_SAMPLES) {
    return { ok: false, message: `Exactly ${INPUT_SAMPLES} input samples are required` };
  }
  const frames: InputFrame[] = [];
  for (let i = 0; i < INPUT_SAMPLES; i += 1) {
    const frame = obj.frames[i] as Record<string, unknown> | null;
    if (
      typeof frame !== 'object' ||
      frame === null ||
      Array.isArray(frame) ||
      Object.keys(frame).sort().join(',') !== 'build,direction,sample' ||
      frame.sample !== i ||
      !Number.isInteger(frame.direction) ||
      (frame.direction as number) < 0 ||
      (frame.direction as number) > IDLE_DIRECTION ||
      typeof frame.build !== 'boolean'
    ) {
      return { ok: false, message: `Input sample ${i} is missing or invalid` };
    }
    frames.push({ sample: i, direction: frame.direction as number, build: frame.build });
  }
  return {
    ok: true,
    value: { runId: obj.runId, contentHash: obj.contentHash, rulesVersion: obj.rulesVersion, frames },
  };
};

/** A full transcript of idle samples (practice fallback, tests). */
export const idleFrames = (): InputFrame[] =>
  Array.from({ length: INPUT_SAMPLES }, (_, sample) => ({
    sample,
    direction: IDLE_DIRECTION,
    build: false,
  }));

// ---------------------------------------------------------------- bootstrap

export type CompetitionStatus = {
  state: CompetitionState;
  dayKey: DayKey;
  dailyNumber: number;
  opensAt: string;
  closesAt: string;
  finalizesAt: string;
  participants: number;
  voidReason: string | null;
  /** True when published after the day opened (emergency or late). */
  lateStart: boolean;
};

export type PostKind = 'daily' | 'other';

export type StreakView = { current: number; longest: number };

export type PlayerView = {
  signedIn: boolean;
  /** Display only; the server re-checks authority on every privileged route. */
  isModerator: boolean;
  displayName: string | null;
  best: number | null;
  rank: number | null;
  streak: StreakView | null;
  activeRun: RunStatusResponse | null;
};

export type UnavailableReason =
  | 'NO_CHALLENGE'
  | 'MANIFEST_MISSING'
  | 'MANIFEST_INVALID'
  | 'RULES_UNSUPPORTED'
  | 'VOIDED'
  | 'NOT_CANONICAL'
  | 'STORAGE_UNAVAILABLE';

export type BootstrapResponse = {
  serverNow: string;
  /** The next 00:00 UTC. */
  nextDayAt: string;
  post: { postId: string; kind: PostKind; canonical: boolean } | null;
  /** The post's own frozen challenge (never today's, for an old post). */
  challenge: { manifest: DailyManifest; competition: CompetitionStatus } | null;
  /** Set when the post's challenge cannot be played. */
  unavailable: { reason: UnavailableReason; message: string } | null;
  /** Another playable challenge offered when this one is unavailable. */
  practiceAlternative: { challengeId: string; dayKey: DayKey; title: string } | null;
  player: PlayerView;
  features: { ranked: boolean; archive: boolean; share: boolean; moderator: boolean };
};

// ---------------------------------------------------------------- rankings

/**
 * GET /api/leaderboard?page=N&day=YYYY-MM-DD (D-025). page is 1-based; day
 * defaults to the trusted post's day and may only name an earlier frozen day.
 */
export type LeaderboardQuery = { page: number; day: DayKey | null };

export type LeaderboardRow = { rank: number; displayName: string; score: number; isMe: boolean };

export type LeaderboardResponse = {
  dayKey: DayKey;
  challengeId: string;
  competition: CompetitionState;
  participants: number;
  page: number;
  pageSize: 25;
  pages: number;
  rows: LeaderboardRow[];
  me: { rank: number; score: number } | null;
  generatedAt: string;
  previousDay: DayKey | null;
};

export type ArchiveEntry = {
  dayKey: DayKey;
  dailyNumber: number;
  challengeId: string;
  title: string;
  description: string;
  postId: string | null;
  competition: CompetitionState;
  /** False when the rules version can no longer run (D08). */
  playable: boolean;
  unavailableReason: string | null;
  myBest: number | null;
};

export type ArchiveResponse = { entries: ArchiveEntry[]; generatedAt: string };

/**
 * GET /api/archive/:dayKey (D-032): one archived day's frozen challenge for
 * in-app preview and practice. Read-only; it never issues a ranked run.
 */
export type ArchiveChallengeResponse = {
  dayKey: DayKey;
  challengeId: string;
  /** The day's canonical published post, if any. */
  postId: string | null;
  manifest: DailyManifest;
  competition: CompetitionStatus;
};

export type ProfileDeleteRequest = { confirm: 'DELETE' };
export type ProfileDeleteResponse = { deleted: true; pendingCleanup: boolean };

// ---------------------------------------------------------------- moderator

export type ValidationIssue = { path: string; message: string; severity: 'error' | 'warning' };

export type RouteResult = {
  strategy: string;
  score: number;
  spentLogs: number;
  bridgesBuilt: number;
  deposits: number;
  firstDepositTick: number | null;
  unreachableLogs: number;
};

export type ValidationReport = {
  contentHash: string;
  ok: boolean;
  issues: ValidationIssue[];
  routes: RouteResult[];
  generatedAt: string;
};

export type ContentState = 'DRAFT' | 'VALIDATED' | 'APPROVED' | 'FROZEN';

export type QueueEntry = {
  dayKey: DayKey;
  challengeId: string;
  title: string;
  contentHash: string;
  state: ContentState;
  approvedBy: string | null;
  approvedAt: string | null;
};

export type PublicationState =
  | 'READY'
  | 'CLAIMED'
  | 'POSTING'
  | 'PUBLISHED'
  | 'RECONCILE_REQUIRED'
  | 'REMOVED'
  | 'FAILED';

export type PublicationView = {
  dayKey: DayKey;
  challengeId: string | null;
  contentHash: string | null;
  state: PublicationState;
  attemptId: string | null;
  postId: string | null;
  lastTransitionAt: string;
  error: string | null;
  duplicates: string[];
};

export type ModStatusResponse = {
  today: DayKey;
  settings: { publishingEnabled: boolean; launchDay: DayKey | null };
  publication: PublicationView | null;
  queue: QueueEntry[];
  queueWarning: boolean;
  health: { job: string; at: string; ok: boolean; detail: string }[];
  recentAudit: { at: string; action: string; actor: string; reason: string }[];
};

export type ModImportRequest = { manifest: unknown };
export type ModImportResponse = { contentHash: string; state: ContentState; report: ValidationReport };
export type ModApproveRequest = { dayKey: DayKey; contentHash: string };
export type ModEnsureRequest = { dayKey: DayKey };
export type ModReconcileRequest = { dayKey: DayKey; action: 'reconcile' | 'adopt' | 'retry-create'; postId?: string };
export type ModVoidRequest = { dayKey: DayKey; reason: string };
export type ModExcludeRequest = { dayKey: DayKey; userId: string; reason: string; restore: boolean };
export type ModSettingsRequest = { publishingEnabled?: boolean; launchDay?: DayKey };

export const DEFAULT_RULES: RulesVersion = RULES_V1;

// ---------------------------------------------------------------- moderator responses (C4, D-030)

/** One imported content record, summarized for the queue and import lists. */
export type ContentSummary = {
  contentHash: string;
  dayKey: DayKey;
  challengeId: string;
  title: string;
  state: ContentState;
  ok: boolean;
  errors: number;
  warnings: number;
  importedAt: string;
};

/** One day's publication and competition as the moderator status shows it. */
export type ModDayView = {
  dayKey: DayKey;
  publication: PublicationView | null;
  /** RECONCILE_REQUIRED, or POSTING whose lease expired. */
  uncertain: boolean;
  /** Automatic reconciliation has stopped; a moderator must adopt or retry. */
  needsModerator: boolean;
  competition: {
    state: CompetitionState;
    challengeId: string | null;
    title: string | null;
    dailyNumber: number | null;
    voidReason: string | null;
  };
  post: { postId: string; canonical: boolean; removed: boolean } | null;
};

/** One day of the moderator's seven-day queue. */
export type ModQueueDay = {
  dayKey: DayKey;
  /** From the launch day, when set. */
  dailyNumber: number | null;
  entry: QueueEntry | null;
  /** Frozen challenge for the day, if any (the day can no longer be edited). */
  frozenChallengeId: string | null;
  /** Imported content for this day other than the queued entry. */
  candidates: ContentSummary[];
};

export type ModAuditView = { at: string; action: string; actor: string; dayKey: DayKey | null; reason: string; detail: string };

/** What GET /api/mod/status adds to ModStatusResponse. */
export type ModStatusExtras = {
  serverNow: string;
  /** Yesterday and today. */
  days: ModDayView[];
  week: ModQueueDay[];
  imports: ContentSummary[];
  audit: ModAuditView[];
  storage: { ok: boolean; failing: string[] };
  cleanup: { backlog: number; backlogCapped: boolean; lastCompletedAt: string | null; inProgress: boolean };
  /** Reviewed drafts bundled with this build, available to import. */
  bundled: number;
};

/** GET /api/mod/status. */
export type ModStatus = ModStatusResponse & ModStatusExtras;

/** GET /api/mod/content/:hash: one stored content record for preview. */
export type ContentView = {
  contentHash: string;
  state: ContentState;
  manifest: DailyManifest;
  report: ValidationReport | null;
  importedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
};

export type ModRankingRow = { rank: number; userId: string; displayName: string; score: number; playerRef: string };
export type ModExcludedRow = {
  userId: string;
  displayName: string;
  playerRef: string;
  score: number | null;
  reason: string;
  excludedAt: string;
  restoredAt: string | null;
};

/** GET /api/mod/leaderboard: moderators only, with user IDs; never served to players. */
export type ModRankingsResponse = {
  dayKey: DayKey;
  page: number;
  pages: number;
  participants: number;
  rows: ModRankingRow[];
  excluded: ModExcludedRow[];
};

/** POST /api/mod/challenges/approve. */
export type ModApproveResponse = {
  dayKey: DayKey;
  contentHash: string;
  status: 'approved' | 'replaced' | 'already-approved';
  /** The previously approved hash for the day, now back to VALIDATED. */
  replaced: string | null;
};

/** POST /api/mod/daily/void. */
export type ModVoidResponse = { dayKey: DayKey; challengeId: string; status: 'voided' | 'already-voided'; voidReason: string };

/** POST /api/mod/settings. */
export type ModSettingsResponse = {
  status: 'updated' | 'unchanged';
  settings: { publishingEnabled: boolean; launchDay: DayKey | null };
};

/** POST /api/mod/leaderboard/exclude (exclude or restore). */
export type ModExcludeResponse = {
  dayKey: DayKey;
  playerRef: string;
  status: 'excluded' | 'already-excluded' | 'restored' | 'not-excluded';
  score: number | null;
};

export type ModBundledImport = {
  file: number;
  dayKey: DayKey | null;
  contentHash: string | null;
  state: ContentState | null;
  error: string | null;
};

/** POST /api/mod/challenges/import-bundled. */
export type ModBundledImportResponse = { results: ModBundledImport[] };

/** Outcome of one publication service call (ensure, reconcile, adopt, retry-create). */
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

/** POST /api/mod/daily/ensure and /api/mod/daily/reconcile. */
export type ModPublishResponse = { result: PublishResult; publication: PublicationView | null };

// ---------------------------------------------------------------- prepare from templates (C6, D-034)

/** POST /api/mod/challenges/prepare. Defaults: today, 7 days (at most 14). */
export type ModPrepareRequest = { startDay?: DayKey; days?: number };

export type ModPrepareStatus =
  /** Materialized, validated and stored by its exact hash (VALIDATED, or DRAFT if a check failed). */
  | 'imported'
  /** That exact hash was already stored; nothing changed. */
  | 'existing'
  /** The day is frozen, publishing, or before the launch day; nothing was prepared. */
  | 'skipped'
  /** The template or the import failed; see detail. */
  | 'failed';

export type ModPrepareResult = {
  dayKey: DayKey;
  dailyNumber: number;
  templateId: string;
  status: ModPrepareStatus;
  contentHash: string | null;
  state: ContentState | null;
  /** The day's approved (or frozen) hash; preparing never changes it. */
  approvedHash: string | null;
  detail: string | null;
};

export type ModPrepareResponse = {
  startDay: DayKey;
  days: number;
  /** Daily #1 for numbering and the template rotation: the launch day, or the start day when none is set. */
  anchorDay: DayKey;
  launchDay: DayKey | null;
  results: ModPrepareResult[];
};
