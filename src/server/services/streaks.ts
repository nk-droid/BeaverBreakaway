import type { StreakView } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { addDays, isDayKey, type DayKey } from '../../shared/contracts/time.ts';
import { longestConsecutiveRun, readProfile } from '../storage/profile.ts';

/**
 * Owner: A60 (server half, implemented in the A31 lane). Daily streaks
 * derived from the profile's participation days (BACKEND "Progress and
 * streaks"). A day counts once a completed ranked run for it was accepted,
 * including a zero score; practice and rejected runs never count.
 *
 *  - current: consecutive participated UTC days ending today, or ending
 *    yesterday while today is still open (the streak breaks only when a
 *    whole UTC day passes without a run);
 *  - longest: the longer of the stored longestStreak and the longest run in
 *    the kept days.
 *
 * Days are a sorted, duplicate-free set, so a late old-day completion only
 * fills its own slot (it can join two runs, never break or double-count a
 * newer day) and a repeated day adds nothing.
 *
 * Precision limit (D-027): the profile keeps the newest PROFILE_DAYS_KEPT
 * (60) days and no current-streak length. A streak longer than the kept
 * window is reported as the window's length (60, or 61 on the day it was
 * last extended); finished streaks keep their full length in longestStreak.
 */

/** Derives the streak view from participation days as of `today`. Pure. */
export const deriveStreak = (days: readonly DayKey[], storedLongest: number, today: DayKey): StreakView => {
  const set = new Set(days.filter((day) => isDayKey(day) && day <= today));
  const end = set.has(today) ? today : set.has(addDays(today, -1)) ? addDays(today, -1) : null;
  let current = 0;
  for (let day = end; day !== null && set.has(day); day = addDays(day, -1)) current += 1;
  const derived = longestConsecutiveRun([...set].sort());
  return { current, longest: Math.max(storedLongest, derived, current) };
};

/** The signed-in player's streak; zero for a player who has never completed a ranked run. */
export const readStreak = async (deps: Deps, userId: string, today: DayKey): Promise<StreakView | null> => {
  const profile = await readProfile(deps, userId);
  if (!profile) return { current: 0, longest: 0 };
  return deriveStreak(profile.days, profile.longestStreak, today);
};
