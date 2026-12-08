import type {
  ApiError,
  ContentState,
  PublicationState,
  RunState,
  ValidationReport,
  VerifiedReceipt,
} from './api.ts';
import type { DailyManifest } from './manifest.ts';
import type { RulesVersion } from './rules.ts';
import { DAY_MS, type DayKey } from './time.ts';

/**
 * Redis key names, retention and record shapes (BACKEND_AND_LEADERBOARDS.md
 * "Redis record layout"). Keys are already isolated per installation by the
 * platform; `bb:v1:` versions the application schema. Values are JSON
 * strings unless noted. Nothing outside this file builds a key string.
 */

export const KEY_PREFIX = 'bb:v1:';

export const Keys = {
  /** JSON Settings. */
  settings: () => `${KEY_PREFIX}settings`,
  /** Hash: dayKey -> contentHash of the approved content for that day. */
  queue: () => `${KEY_PREFIX}queue`,
  /** JSON ContentRecord, by content hash (drafts, validated, approved). */
  content: (contentHash: string) => `${KEY_PREFIX}content:${contentHash}`,
  /**
   * Sorted set: member contentHash, score = importedAt ms (C4, D-030). The
   * recent-import index; entries older than Retention.contentMs are pruned.
   */
  contentIndex: () => `${KEY_PREFIX}contentIndex`,
  /** JSON ChallengeRecord (frozen manifest + lifecycle). */
  challenge: (challengeId: string) => `${KEY_PREFIX}challenge:${challengeId}`,
  /** Hash: dayKey -> challengeId of the frozen challenge for that day. */
  dayChallenge: () => `${KEY_PREFIX}days`,
  /** JSON PostRecord. */
  post: (postId: string) => `${KEY_PREFIX}post:${postId}`,
  /** JSON PublicationRecord. */
  publish: (dayKey: DayKey) => `${KEY_PREFIX}publish:${dayKey}`,
  /** JSON RunRecord. */
  run: (runId: string) => `${KEY_PREFIX}run:${runId}`,
  /** String: the caller's active runId. */
  active: (userId: string) => `${KEY_PREFIX}active:${userId}`,
  /** JSON BestRecord. */
  best: (dayKey: DayKey, userId: string) => `${KEY_PREFIX}best:${dayKey}:${userId}`,
  /** Sorted set: member userId, score = best banked logs. */
  leaderboard: (dayKey: DayKey) => `${KEY_PREFIX}lb:${dayKey}`,
  /** Hash: String(score) -> number of players whose best is that score. */
  buckets: (dayKey: DayKey) => `${KEY_PREFIX}buckets:${dayKey}`,
  /** Hash: userId -> JSON ExclusionRecord for one day. */
  exclusions: (dayKey: DayKey) => `${KEY_PREFIX}exclusions:${dayKey}`,
  /** JSON ProfileRecord. */
  profile: (userId: string) => `${KEY_PREFIX}profile:${userId}`,
  /** Sorted set: member dayKey, score = day start ms; index for data removal. */
  userDays: (userId: string) => `${KEY_PREFIX}userDays:${userId}`,
  /** JSON diagnostic replay sample (bounded, see REPLAY_SAMPLES_PER_DAY). */
  replay: (dayKey: DayKey, userId: string) => `${KEY_PREFIX}replay:${dayKey}:${userId}`,
  /** Counter of stored replay samples for a day. */
  replayCount: (dayKey: DayKey) => `${KEY_PREFIX}replayCount:${dayKey}`,
  /** JSON AuditRecord. */
  audit: (recordId: string) => `${KEY_PREFIX}audit:${recordId}`,
  /** Sorted set: member auditId, score = ms; bounded recent index. */
  auditIndex: () => `${KEY_PREFIX}auditIndex`,
  /** Hash: job name -> JSON HealthEntry. */
  health: () => `${KEY_PREFIX}health`,
  /** Sorted set: member = any expiring key, score = absolute expiry ms. Cleanup index. */
  expiryIndex: () => `${KEY_PREFIX}expiry`,
  /** JSON cleanup cursor/progress. */
  cleanup: () => `${KEY_PREFIX}cleanup`,
  /** Counter for a rate-limit window: kind is 'start' | 'submit' | 'join' | 'inputs' (D-038). */
  rate: (kind: 'start' | 'submit' | 'join' | 'inputs', userId: string, windowStart: number) =>
    `${KEY_PREFIX}rate:${kind}:${userId}:${windowStart}`,
  /** Hash: userId -> '1' for direct thread shares on a day. */
  shared: (dayKey: DayKey) => `${KEY_PREFIX}shared:${dayKey}`,
  /** JSON platform probe report (M0 verification). */
  probe: () => `${KEY_PREFIX}probe`,
} as const;

/** Retention windows (absolute deadlines are derived from a governing instant). */
export const Retention = {
  challengeAfterCloseMs: 180 * DAY_MS,
  postAfterCloseMs: 180 * DAY_MS,
  publishMs: 180 * DAY_MS,
  runAfterFinishMs: 1 * DAY_MS,
  bestAfterCloseMs: 30 * DAY_MS,
  leaderboardAfterCloseMs: 30 * DAY_MS,
  profileAfterActivityMs: 180 * DAY_MS,
  userDaysMs: 180 * DAY_MS,
  replayMs: 7 * DAY_MS,
  auditMs: 90 * DAY_MS,
  contentMs: 180 * DAY_MS,
} as const;

export const REPLAY_SAMPLES_PER_DAY = 20;
export const QUEUE_WARNING_DEPTH = 3;
export const LEADERBOARD_PAGE_SIZE = 25;
export const RATE_LIMITS = {
  start: { max: 12, windowMs: 10 * 60_000 },
  submit: { max: 6, windowMs: 60_000 },
  /** Live joins (D-038). */
  join: { max: 20, windowMs: 600_000 },
  /** Live input batches, about one per 200 ms with headroom (D-038). */
  inputs: { max: 8, windowMs: 1_000 },
} as const;

// ---------------------------------------------------------------- records

export type Settings = {
  schemaVersion: 1;
  /** Automatic daily posting; off until a moderator enables it. */
  publishingEnabled: boolean;
  /** Daily #1; set by a moderator before enabling publishing. */
  launchDay: DayKey | null;
  initializedAt: number;
};

export type ContentRecord = {
  contentHash: string;
  state: ContentState;
  manifest: DailyManifest;
  report: ValidationReport | null;
  importedBy: string;
  importedAt: number;
  approvedBy: string | null;
  approvedAt: number | null;
};

export type ChallengeRecord = {
  manifest: DailyManifest;
  frozenAt: number;
  voided: { reason: string; by: string; at: number } | null;
};

export type PostRecord = {
  postId: string;
  dayKey: DayKey;
  challengeId: string;
  contentHash: string;
  rulesVersion: RulesVersion;
  canonical: boolean;
  removedAt: number | null;
};

export type PublicationRecord = {
  dayKey: DayKey;
  challengeId: string | null;
  contentHash: string | null;
  state: PublicationState;
  attemptId: string | null;
  /** Random token of the current claim owner. */
  owner: string | null;
  leaseExpiresAt: number | null;
  lastTransitionAt: number;
  postId: string | null;
  /** Posts found by reconciliation beyond the canonical one. */
  duplicates: string[];
  reconcileAttempts: number;
  /** Bounded, categorized summary; never tokens or bodies. */
  error: string | null;
};

export type RunRecord = {
  runId: string;
  userId: string;
  postId: string;
  dayKey: DayKey;
  challengeId: string;
  contentHash: string;
  rulesVersion: RulesVersion;
  issuedAt: number;
  startAt: number;
  finishAt: number;
  submitBy: number;
  state: RunState;
  firstReceivedAt: number | null;
  inputHash: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  receipt: VerifiedReceipt | null;
  error: ApiError | null;
};

export type BestRecord = {
  userId: string;
  dayKey: DayKey;
  score: number;
  runId: string;
  acceptedAt: number;
  bestHaul: number;
  bridgesBuilt: number;
  /** Set while a moderator exclusion is active; ranking membership removed. */
  excluded: boolean;
};

export type ExclusionRecord = { reason: string; by: string; at: number; restoredAt: number | null };

export type ProfileRecord = {
  userId: string;
  /** Bounded recent participation, newest last (UTC day keys). */
  days: DayKey[];
  longestStreak: number;
  preferences: { sound: boolean; reducedMotion: boolean | null };
  lastActiveAt: number;
};

export type AuditRecord = {
  id: string;
  at: number;
  actor: string;
  action: string;
  dayKey: DayKey | null;
  reason: string;
  detail: string;
};

export type HealthEntry = { at: number; ok: boolean; detail: string };

/** How many recent participation days a profile keeps. */
export const PROFILE_DAYS_KEPT = 60;
