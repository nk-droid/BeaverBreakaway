import type { BootstrapResponse, CompetitionStatus, RunStatusResponse, StreakView } from '../../shared/contracts/api.ts';
import { parsePostData } from '../../shared/contracts/manifest.ts';
import { nextRoundStart } from '../../shared/contracts/live.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import type { ChallengeRecord } from '../../shared/contracts/storage.ts';
import {
  DAY_MS,
  competitionState,
  dayKeyOf,
  dayStartMs,
  dayWindow,
  isoOf,
  type DayKey,
} from '../../shared/contracts/time.ts';
import { loadChallenge, readDayIndex } from '../storage/challenges.ts';
import { lookupActiveRun, resolvePostChallenge, runStatusOf, unavailableOf, type PostResolution } from './session.ts';
import { readStanding, type Standing } from './standing.ts';
import { readStreak } from './streaks.ts';

/**
 * GET /api/bootstrap (A30). Everything the client needs before play:
 * server time, the post's own frozen challenge and competition status (an
 * old post keeps its own challenge, D06), why it is unavailable, a practice
 * alternative, and the caller's player view. Storage failures degrade to
 * `unavailable: STORAGE_UNAVAILABLE` or empty player fields rather than an
 * error, so practice keeps working.
 */

/**
 * A challenge frozen more than this long after its day opened is marked
 * `lateStart`. Publication freezes the manifest immediately before creating
 * the post (POSTING "Safe publication algorithm" step 5), so frozenAt
 * approximates the publication time; the grace covers the 00:00 job and
 * one watchdog period.
 */
export const LATE_START_GRACE_MS = 5 * 60_000;

/** At most this many recent frozen days are checked for a practice alternative. */
export const PRACTICE_SCAN_LIMIT = 7;

const NO_STANDING: Standing = { best: null, rank: null, participants: 0 };

/** Runs a read that may fail; on failure logs it and returns the fallback. */
const guarded = async <T>(deps: Deps, part: string, read: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await read();
  } catch {
    deps.log.event({ action: `bootstrap.${part}`, status: 'error', error: 'read failed' });
    return fallback;
  }
};

/** Competition status from the challenge's own UTC window and void flag; a late job never extends it. */
export const competitionStatusOf = (record: ChallengeRecord, now: number, participants: number): CompetitionStatus => {
  const { manifest, voided } = record;
  const day = dayWindow(manifest.dayKey);
  return {
    state: competitionState(now, day, voided !== null),
    dayKey: manifest.dayKey,
    dailyNumber: manifest.dailyNumber,
    opensAt: isoOf(day.opensAt),
    closesAt: isoOf(day.closesAt),
    finalizesAt: isoOf(day.finalizesAt),
    participants,
    voidReason: voided?.reason ?? null,
    lateStart: record.frozenAt > day.opensAt + LATE_START_GRACE_MS,
  };
};

/**
 * The newest frozen challenge, other than `exclude`, whose day has started
 * and that is valid and not voided. Future days are never revealed.
 */
export const findPracticeAlternative = async (
  deps: Deps,
  today: DayKey,
  exclude: ReadonlySet<string>
): Promise<BootstrapResponse['practiceAlternative']> => {
  const candidates = (await readDayIndex(deps))
    .filter((entry) => entry.dayKey <= today && !exclude.has(entry.challengeId))
    .slice(0, PRACTICE_SCAN_LIMIT);
  for (const { dayKey, challengeId } of candidates) {
    const loaded = await loadChallenge(deps, challengeId);
    if (loaded.ok && loaded.record.voided === null && loaded.record.manifest.dayKey === dayKey) {
      return { challengeId, dayKey, title: loaded.record.manifest.title };
    }
  }
  return null;
};

export const buildBootstrap = async (deps: Deps): Promise<BootstrapResponse> => {
  const now = deps.clock.now();
  const today = dayKeyOf(now);
  const ctx = deps.context();
  const userId = ctx.userId || undefined;

  let resolved: PostResolution;
  try {
    resolved = await resolvePostChallenge(deps);
  } catch {
    deps.log.event({ action: 'bootstrap.post', status: 'error', error: 'storage unavailable' });
    resolved = {
      post: ctx.postId
        ? { postId: ctx.postId, kind: parsePostData(ctx.postData) ? 'daily' : 'other', canonical: false }
        : null,
      challenge: null,
      unavailable: unavailableOf('STORAGE_UNAVAILABLE'),
      referencedChallengeIds: [],
    };
  }
  const challenge = resolved.challenge;

  const [standing, isModerator, displayName, streak, activeRun] = await Promise.all([
    challenge
      ? guarded(deps, 'standing', () => readStanding(deps, challenge.manifest.dayKey, userId), NO_STANDING)
      : NO_STANDING,
    userId ? guarded(deps, 'moderator', () => deps.reddit.isModerator(userId), false) : false,
    userId
      ? (ctx.username ?? guarded(deps, 'displayName', () => deps.reddit.displayName(userId), null))
      : null,
    userId ? guarded<StreakView | null>(deps, 'streak', () => readStreak(deps, userId, today), null) : null,
    userId
      ? guarded<RunStatusResponse | null>(
          deps,
          'activeRun',
          async () => {
            const { live } = await lookupActiveRun(deps, userId, now);
            return live ? runStatusOf(live) : null;
          },
          null
        )
      : null,
  ]);

  const competition = challenge ? competitionStatusOf(challenge, now, standing.participants) : null;
  const playable = challenge !== null && resolved.unavailable === null;
  const canonical = resolved.post?.canonical === true;
  // Ranked play is live (D-037): today's canonical open daily with a live round
  // still to start before the close. Independent of sign-in, so the client can
  // offer the sign-in prompt for it.
  const ranked =
    playable &&
    canonical &&
    competition?.state === 'OPEN' &&
    challenge.manifest.dayKey === today &&
    nextRoundStart(now) < dayWindow(challenge.manifest.dayKey).closesAt;

  const practiceAlternative = resolved.unavailable
    ? await guarded(
        deps,
        'practiceAlternative',
        () => findPracticeAlternative(deps, today, new Set(resolved.referencedChallengeIds)),
        null
      )
    : null;

  return {
    serverNow: isoOf(now),
    nextDayAt: isoOf(dayStartMs(today) + DAY_MS),
    post: resolved.post,
    challenge: challenge && competition ? { manifest: challenge.manifest, competition } : null,
    unavailable: resolved.unavailable,
    practiceAlternative,
    player: {
      signedIn: userId !== undefined,
      isModerator,
      displayName: userId ? displayName : null,
      best: userId ? standing.best : null,
      rank: userId ? standing.rank : null,
      streak,
      activeRun,
    },
    features: {
      ranked,
      archive: resolved.unavailable?.reason !== 'STORAGE_UNAVAILABLE',
      share: playable && canonical,
      moderator: isModerator,
    },
  };
};
