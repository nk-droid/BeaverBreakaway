import type { UnavailableReason } from '../../shared/contracts/api.ts';
import { ID_PATTERN, parseManifest } from '../../shared/contracts/manifest.ts';
import { isRulesVersion } from '../../shared/contracts/rules.ts';
import {
  Keys,
  type ChallengeRecord,
  type PostRecord,
  type PublicationRecord,
  type Settings,
} from '../../shared/contracts/storage.ts';
import { isDayKey, type DayKey } from '../../shared/contracts/time.ts';
import { decodeJson, readJson, reportCorrupt, type StoreDeps } from './json.ts';
import { isPostRecord, isSettings, isStoredChallenge } from './records.ts';

/**
 * Read-only repositories for records written by daily publishing (A50):
 * settings, frozen challenges, the day -> challenge index and post records.
 */

export const readSettings = (deps: StoreDeps): Promise<Settings | null> =>
  readJson(deps, Keys.settings(), 'settings', isSettings);

/** The post's stored challenge reference; null when missing or corrupt. */
export const readPost = async (deps: StoreDeps, postId: string): Promise<PostRecord | null> => {
  const record = await readJson(deps, Keys.post(postId), 'post', isPostRecord);
  if (record && record.postId !== postId) {
    reportCorrupt(deps, 'post', 'postId does not match its key', { dayKey: record.dayKey });
    return null;
  }
  return record;
};

export type ChallengeLoadFailure = Extract<UnavailableReason, 'MANIFEST_MISSING' | 'MANIFEST_INVALID' | 'RULES_UNSUPPORTED'>;

export type ChallengeLoad =
  | { ok: true; record: ChallengeRecord }
  | { ok: false; reason: ChallengeLoadFailure };

/**
 * Loads a frozen challenge and revalidates its manifest with parseManifest
 * (exact schema, supported rules, content hash) on every load.
 *
 *  - absent key                              -> MANIFEST_MISSING
 *  - not JSON, bad envelope, failed parse,
 *    or a manifest filed under another ID    -> MANIFEST_INVALID (logged)
 *  - a manifest naming an unsupported rules
 *    version                                 -> RULES_UNSUPPORTED (logged)
 *
 * A failed load is never repaired or substituted; callers report it.
 */
export const loadChallenge = async (deps: StoreDeps, challengeId: string): Promise<ChallengeLoad> => {
  const raw = await deps.redis.get(Keys.challenge(challengeId));
  if (raw === undefined) return { ok: false, reason: 'MANIFEST_MISSING' };
  const stored = decodeJson(deps, raw, 'challenge', isStoredChallenge);
  if (!stored) return { ok: false, reason: 'MANIFEST_INVALID' };

  const rules = (stored.manifest as { rulesVersion?: unknown }).rulesVersion;
  if (typeof rules === 'string' && !isRulesVersion(rules)) {
    reportCorrupt(deps, 'challenge', 'unsupported rules version');
    return { ok: false, reason: 'RULES_UNSUPPORTED' };
  }
  const parsed = parseManifest(stored.manifest);
  if (!parsed.ok) {
    const first = parsed.errors[0];
    reportCorrupt(deps, 'challenge', `manifest ${first ? `${first.path || '(root)'} ${first.message}` : 'invalid'}`);
    return { ok: false, reason: 'MANIFEST_INVALID' };
  }
  const manifest = parsed.value;
  if (manifest.challengeId !== challengeId) {
    reportCorrupt(deps, 'challenge', 'challengeId does not match its key', { dayKey: manifest.dayKey });
    return { ok: false, reason: 'MANIFEST_INVALID' };
  }
  return { ok: true, record: { manifest, frozenAt: stored.frozenAt, voided: stored.voided } };
};

export type DayIndexEntry = { dayKey: DayKey; challengeId: string };

/**
 * The frozen day -> challenge index, newest day first. Malformed entries
 * are skipped and logged.
 */
export const readDayIndex = async (deps: StoreDeps): Promise<DayIndexEntry[]> => {
  const all = await deps.redis.hGetAll(Keys.dayChallenge());
  const entries: DayIndexEntry[] = [];
  for (const [dayKey, challengeId] of Object.entries(all)) {
    if (isDayKey(dayKey) && ID_PATTERN.test(challengeId)) entries.push({ dayKey, challengeId });
    else reportCorrupt(deps, 'day index entry', 'invalid day or challenge ID');
  }
  return entries.sort((a, b) => (a.dayKey < b.dayKey ? 1 : a.dayKey > b.dayKey ? -1 : 0));
};

/** The challenge frozen for one day, or null. */
export const readDayChallengeId = async (deps: StoreDeps, dayKey: DayKey): Promise<string | null> => {
  const challengeId = await deps.redis.hGet(Keys.dayChallenge(), dayKey);
  if (challengeId === undefined) return null;
  if (!ID_PATTERN.test(challengeId)) {
    reportCorrupt(deps, 'day index entry', 'invalid challenge ID', { dayKey });
    return null;
  }
  return challengeId;
};

/**
 * The day's canonical post ID, from the publication record (written by
 * A50), confirmed against the post's own record: published, canonical, not
 * removed and bound to `challengeId`. Null otherwise.
 */
export const readPublishedPostId = async (deps: StoreDeps, dayKey: DayKey, challengeId: string): Promise<string | null> => {
  const raw = await deps.redis.get(Keys.publish(dayKey));
  if (raw === undefined) return null;
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    reportCorrupt(deps, 'publication', 'not JSON', { dayKey });
    return null;
  }
  const { state, postId } = (typeof record === 'object' && record !== null ? record : {}) as Partial<PublicationRecord>;
  if (state !== 'PUBLISHED' || typeof postId !== 'string' || postId.length === 0) return null;
  const post = await readPost(deps, postId);
  return post && post.canonical && post.removedAt === null && post.dayKey === dayKey && post.challengeId === challengeId
    ? postId
    : null;
};

/** Display fields of a stored challenge, read even when its manifest no longer validates (D08). */
export type ChallengeMetadata = {
  title: string | null;
  description: string | null;
  dailyNumber: number | null;
  voided: boolean;
};

/**
 * Best-effort display metadata for an archive entry whose manifest cannot
 * be loaded (missing, invalid or on retired rules). Every field is checked
 * against the manifest schema's limits; anything else is null. Never used
 * for gameplay.
 */
export const readChallengeMetadata = async (deps: StoreDeps, challengeId: string): Promise<ChallengeMetadata> => {
  const none: ChallengeMetadata = { title: null, description: null, dailyNumber: null, voided: false };
  const raw = await deps.redis.get(Keys.challenge(challengeId));
  if (raw === undefined) return none;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return none;
  }
  if (typeof value !== 'object' || value === null) return none;
  const { manifest, voided } = value as { manifest?: unknown; voided?: unknown };
  const m = (typeof manifest === 'object' && manifest !== null ? manifest : {}) as Record<string, unknown>;
  const text = (field: unknown, max: number): string | null =>
    typeof field === 'string' && field.length > 0 && field.length <= max ? field : null;
  return {
    title: text(m.title, 60),
    description: text(m.description, 160),
    dailyNumber: Number.isSafeInteger(m.dailyNumber) && (m.dailyNumber as number) >= 1 ? (m.dailyNumber as number) : null,
    voided: typeof voided === 'object' && voided !== null,
  };
};
