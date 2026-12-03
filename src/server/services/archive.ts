import type {
  ArchiveChallengeResponse,
  ArchiveEntry,
  ArchiveResponse,
  UnavailableReason,
} from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, Retention } from '../../shared/contracts/storage.ts';
import { competitionState, dailyNumber, dayKeyOf, dayWindow, isDayKey, isoOf } from '../../shared/contracts/time.ts';
import { fail } from '../routes/http.ts';
import {
  decodeJson,
  isBestRecord,
  loadChallenge,
  readChallengeMetadata,
  readDayIndex,
  readPublishedPostId,
  readSettings,
  type DayIndexEntry,
} from '../storage/index.ts';
import { competitionStatusOf } from './bootstrap.ts';
import { UNAVAILABLE_MESSAGES } from './session.ts';

/**
 * GET /api/archive (A60 server half). The frozen days, newest first, from
 * the day index only: an entry is never invented for a day without a
 * frozen challenge (D07), and nothing after today is revealed. Bounded to
 * ARCHIVE_DAYS days still within challenge retention.
 *
 * Each entry keeps its own frozen challenge and canonical post (D06: an old
 * post stays its own challenge, practice only once its competition ends).
 * `playable` is false, with an honest reason, when the manifest is missing
 * or invalid, its rules version can no longer run (D08), or the day was
 * voided; such entries still show whatever metadata can be read, and are
 * never offered as gameplay with substituted rules or content.
 */

export const ARCHIVE_DAYS = 30;

/**
 * The archive window: the newest ARCHIVE_DAYS frozen days on or before
 * today that are still within challenge retention. The archive list and
 * the per-day detail both use it, so a day is openable exactly when listed.
 */
export const archiveDays = async (deps: Deps, now: number): Promise<DayIndexEntry[]> => {
  const today = dayKeyOf(now);
  return (await readDayIndex(deps))
    .filter((entry) => entry.dayKey <= today && dayWindow(entry.dayKey).closesAt + Retention.challengeAfterCloseMs > now)
    .slice(0, ARCHIVE_DAYS);
};

export const readArchive = async (deps: Deps): Promise<ArchiveResponse> => {
  const now = deps.clock.now();
  const userId = deps.context().userId || undefined;
  const days = await archiveDays(deps, now);
  if (days.length === 0) return { entries: [], generatedAt: isoOf(now) };

  const [settings, bests] = await Promise.all([
    readSettings(deps),
    userId ? deps.redis.mGet(days.map((entry) => Keys.best(entry.dayKey, userId))) : Promise.resolve([]),
  ]);

  const entries = await Promise.all(
    days.map(async ({ dayKey, challengeId }, i): Promise<ArchiveEntry> => {
      const [loaded, postId] = await Promise.all([
        loadChallenge(deps, challengeId),
        readPublishedPostId(deps, dayKey, challengeId),
      ]);
      const rawBest = bests[i];
      const best = rawBest === undefined ? null : decodeJson(deps, rawBest, 'best', isBestRecord, { dayKey });
      const myBest = best && best.userId === userId && !best.excluded ? best.score : null;
      const window = dayWindow(dayKey);

      if (loaded.ok && loaded.record.manifest.dayKey === dayKey) {
        const { manifest, voided } = loaded.record;
        return {
          dayKey,
          dailyNumber: manifest.dailyNumber,
          challengeId,
          title: manifest.title,
          description: manifest.description,
          postId,
          competition: competitionState(now, window, voided !== null),
          playable: voided === null,
          unavailableReason: voided ? UNAVAILABLE_MESSAGES.VOIDED : null,
          myBest,
        };
      }

      const reason: UnavailableReason = loaded.ok ? 'MANIFEST_INVALID' : loaded.reason;
      const meta = await readChallengeMetadata(deps, challengeId);
      const fallbackNumber = settings?.launchDay ? dailyNumber(settings.launchDay, dayKey) : 0;
      const number = meta.dailyNumber ?? Math.max(0, fallbackNumber);
      return {
        dayKey,
        dailyNumber: number,
        challengeId,
        title: meta.title ?? (number > 0 ? `Daily #${number}` : 'Daily challenge'),
        description: meta.description ?? '',
        postId,
        competition: competitionState(now, window, meta.voided),
        playable: false,
        unavailableReason: UNAVAILABLE_MESSAGES[reason],
        myBest,
      };
    })
  );
  return { entries, generatedAt: isoOf(now) };
};

/**
 * GET /api/archive/:dayKey (D-032): one archived day's frozen challenge for
 * preview and practice. The day must be in the archive window, else
 * NOT_FOUND (also for malformed and future days). A voided, missing,
 * invalid or unsupported-rules day is CHALLENGE_UNAVAILABLE with the honest
 * reason; no other content is ever substituted. Read-only and open to
 * anonymous callers: it never issues a run, and ranked starts keep deriving
 * their day from the trusted post.
 */
export const readArchivedChallenge = async (deps: Deps, dayKey: string): Promise<ArchiveChallengeResponse> => {
  const now = deps.clock.now();
  const entry = isDayKey(dayKey) ? (await archiveDays(deps, now)).find((day) => day.dayKey === dayKey) : undefined;
  if (!entry) return fail('NOT_FOUND', 'That day is not in the archive.');
  const loaded = await loadChallenge(deps, entry.challengeId);
  if (!loaded.ok) return fail('CHALLENGE_UNAVAILABLE', UNAVAILABLE_MESSAGES[loaded.reason]);
  const { record } = loaded;
  if (record.manifest.dayKey !== dayKey) return fail('CHALLENGE_UNAVAILABLE', UNAVAILABLE_MESSAGES.MANIFEST_INVALID);
  if (record.voided) return fail('CHALLENGE_UNAVAILABLE', UNAVAILABLE_MESSAGES.VOIDED);
  const [postId, participants] = await Promise.all([
    readPublishedPostId(deps, dayKey, entry.challengeId),
    deps.redis.zCard(Keys.leaderboard(dayKey)),
  ]);
  return {
    dayKey,
    challengeId: entry.challengeId,
    postId,
    manifest: record.manifest,
    competition: competitionStatusOf(record, now, participants),
  };
};
