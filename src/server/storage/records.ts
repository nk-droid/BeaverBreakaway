import { RUN_ID_PATTERN, isApiError, type RunState, type VerifiedReceipt } from '../../shared/contracts/api.ts';
import { HASH_PATTERN, ID_PATTERN } from '../../shared/contracts/manifest.ts';
import { isRulesVersion } from '../../shared/contracts/rules.ts';
import type {
  BestRecord,
  ChallengeRecord,
  ExclusionRecord,
  PostRecord,
  ProfileRecord,
  RunRecord,
  Settings,
} from '../../shared/contracts/storage.ts';
import { isDayKey, parseIso } from '../../shared/contracts/time.ts';

/**
 * Runtime guards for the stored record shapes in contracts/storage.ts.
 * They check every field the contract declares (types, ranges, patterns)
 * and tolerate nothing missing. Extra fields are ignored. Other lanes may
 * reuse them when they read these records.
 */

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const isIntOrNull = (value: unknown): value is number | null => value === null || isInt(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isId = (value: unknown): value is string => typeof value === 'string' && ID_PATTERN.test(value);
const isHash = (value: unknown): value is string => typeof value === 'string' && HASH_PATTERN.test(value);

export const RUN_STATES: readonly RunState[] = ['ISSUED', 'VERIFYING', 'ACCEPTED', 'REJECTED', 'ABANDONED', 'EXPIRED'];
export const isRunState = (value: unknown): value is RunState => RUN_STATES.includes(value as RunState);

export const isSettings = (value: unknown): value is Settings =>
  isObj(value) &&
  value.schemaVersion === 1 &&
  typeof value.publishingEnabled === 'boolean' &&
  (value.launchDay === null || isDayKey(value.launchDay)) &&
  isInt(value.initializedAt);

/**
 * A ChallengeRecord whose manifest has not been validated yet. The manifest
 * is checked separately with parseManifest so a failure can be reported as
 * MANIFEST_INVALID or RULES_UNSUPPORTED instead of "missing".
 */
export type StoredChallenge = Omit<ChallengeRecord, 'manifest'> & { manifest: unknown };

export const isStoredChallenge = (value: unknown): value is StoredChallenge =>
  isObj(value) &&
  isObj(value.manifest) &&
  isInt(value.frozenAt) &&
  (value.voided === null ||
    (isObj(value.voided) &&
      typeof value.voided.reason === 'string' &&
      typeof value.voided.by === 'string' &&
      isInt(value.voided.at)));

export const isPostRecord = (value: unknown): value is PostRecord =>
  isObj(value) &&
  isText(value.postId) &&
  isDayKey(value.dayKey) &&
  isId(value.challengeId) &&
  isHash(value.contentHash) &&
  isRulesVersion(value.rulesVersion) &&
  typeof value.canonical === 'boolean' &&
  isIntOrNull(value.removedAt);

export const isVerifiedReceipt = (value: unknown): value is VerifiedReceipt =>
  isObj(value) &&
  typeof value.runId === 'string' &&
  RUN_ID_PATTERN.test(value.runId) &&
  isId(value.challengeId) &&
  isInt(value.score) &&
  isInt(value.bestHaul) &&
  isInt(value.bridgesBuilt) &&
  isInt(value.spentLogs) &&
  isText(value.finalStateHash) &&
  isText(value.inputHash) &&
  parseIso(value.acceptedAt) !== null &&
  isInt(value.personalBest) &&
  typeof value.improved === 'boolean';

export const isRunRecord = (value: unknown): value is RunRecord =>
  isObj(value) &&
  typeof value.runId === 'string' &&
  RUN_ID_PATTERN.test(value.runId) &&
  isText(value.userId) &&
  isText(value.postId) &&
  isDayKey(value.dayKey) &&
  isId(value.challengeId) &&
  isHash(value.contentHash) &&
  isRulesVersion(value.rulesVersion) &&
  isInt(value.issuedAt) &&
  isInt(value.startAt) &&
  isInt(value.finishAt) &&
  isInt(value.submitBy) &&
  isRunState(value.state) &&
  isIntOrNull(value.firstReceivedAt) &&
  isTextOrNull(value.inputHash) &&
  isTextOrNull(value.leaseOwner) &&
  isIntOrNull(value.leaseExpiresAt) &&
  (value.receipt === null || isVerifiedReceipt(value.receipt)) &&
  (value.error === null || isApiError(value.error));

export const isBestRecord = (value: unknown): value is BestRecord =>
  isObj(value) &&
  isText(value.userId) &&
  isDayKey(value.dayKey) &&
  isInt(value.score) &&
  value.score >= 0 &&
  typeof value.runId === 'string' &&
  RUN_ID_PATTERN.test(value.runId) &&
  isInt(value.acceptedAt) &&
  isInt(value.bestHaul) &&
  isInt(value.bridgesBuilt) &&
  typeof value.excluded === 'boolean';

export const isExclusionRecord = (value: unknown): value is ExclusionRecord =>
  isObj(value) &&
  typeof value.reason === 'string' &&
  typeof value.by === 'string' &&
  isInt(value.at) &&
  isIntOrNull(value.restoredAt);

export const isProfileRecord = (value: unknown): value is ProfileRecord =>
  isObj(value) &&
  isText(value.userId) &&
  Array.isArray(value.days) &&
  value.days.every((day) => isDayKey(day)) &&
  isInt(value.longestStreak) &&
  value.longestStreak >= 0 &&
  isObj(value.preferences) &&
  typeof value.preferences.sound === 'boolean' &&
  (value.preferences.reducedMotion === null || typeof value.preferences.reducedMotion === 'boolean') &&
  isInt(value.lastActiveAt);
