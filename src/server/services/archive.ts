import type { ArchiveEntry, ArchiveResponse, UnavailableReason } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, Retention } from '../../shared/contracts/storage.ts';
import { competitionState, dailyNumber, dayKeyOf, dayWindow, isoOf } from '../../shared/contracts/time.ts';
import {
  decodeJson,
  isBestRecord,
  loadChallenge,
  readChallengeMetadata,
  readDayIndex,
  readPublishedPostId,
  readSettings,
} from '../storage/index.ts';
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

export const readArchive = async (deps: Deps): Promise<ArchiveResponse> => {
  const now = deps.clock.now();
  const today = dayKeyOf(now);
  const userId = deps.context().userId || undefined;
  const days = (await readDayIndex(deps))
    .filter((entry) => entry.dayKey <= today && dayWindow(entry.dayKey).closesAt + Retention.challengeAfterCloseMs > now)
    .slice(0, ARCHIVE_DAYS);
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
