import { Keys, PROFILE_DAYS_KEPT, Retention, type ProfileRecord } from '../../shared/contracts/storage.ts';
import { dayWindow, daysBetween, type DayKey } from '../../shared/contracts/time.ts';
import { setWithExpiry, type ExpiringValueWriter } from './expiry.ts';
import { readJson, reportCorrupt, type StoreDeps } from './json.ts';
import { isProfileRecord } from './records.ts';

/**
 * Player progress (BACKEND "Progress and streaks"): the profile's bounded
 * participation days, and `userDays:{user}`, the index of days holding the
 * player's personal data, used for data removal.
 *
 * A31 appends a day once, when a completed ranked run is first accepted for
 * it. Streak derivation (current/longest as of today) is A60's readStreak;
 * this module only keeps `longestStreak` from losing history when old days
 * are trimmed to PROFILE_DAYS_KEPT.
 */

export const profileExpiresAt = (profile: Pick<ProfileRecord, 'lastActiveAt'>): number =>
  profile.lastActiveAt + Retention.profileAfterActivityMs;

/** The userDays index lives until its newest day's close plus its retention. */
export const userDaysExpiresAt = (newestDay: DayKey): number => dayWindow(newestDay).closesAt + Retention.userDaysMs;

export const newProfile = (userId: string, now: number): ProfileRecord => ({
  userId,
  days: [],
  longestStreak: 0,
  preferences: { sound: true, reducedMotion: null },
  lastActiveAt: now,
});

export const readProfile = async (deps: StoreDeps, userId: string): Promise<ProfileRecord | null> => {
  const record = await readJson(deps, Keys.profile(userId), 'profile', isProfileRecord);
  if (record && record.userId !== userId) {
    reportCorrupt(deps, 'profile', 'userId does not match its key');
    return null;
  }
  return record;
};

export const putProfile = (writer: ExpiringValueWriter, profile: ProfileRecord): Promise<void> =>
  setWithExpiry(writer, Keys.profile(profile.userId), JSON.stringify(profile), profileExpiresAt(profile));

/** Length of the longest run of consecutive UTC days in an ascending, duplicate-free list. */
export const longestConsecutiveRun = (sortedDays: readonly DayKey[]): number => {
  let longest = 0;
  let current = 0;
  for (let i = 0; i < sortedDays.length; i += 1) {
    current = i > 0 && daysBetween(sortedDays[i - 1]!, sortedDays[i]!) === 1 ? current + 1 : 1;
    longest = Math.max(longest, current);
  }
  return longest;
};

/**
 * The profile with `day` recorded as a participation day. Days stay sorted
 * ascending and unique, so a late old-day completion slots into place and
 * never disturbs a newer day (it can only lengthen a streak). Returns
 * `added: false` (and the profile unchanged) when the day is already there.
 */
export const withParticipationDay = (
  profile: ProfileRecord,
  day: DayKey,
  now: number
): { profile: ProfileRecord; added: boolean } => {
  if (profile.days.includes(day)) return { profile, added: false };
  const all = [...profile.days, day].sort();
  return {
    profile: {
      ...profile,
      days: all.slice(-PROFILE_DAYS_KEPT),
      // Measured before trimming. A streak that is still running past the
      // kept window cannot be measured exactly (the record has no current
      // streak length); finished streaks keep their full length.
      longestStreak: Math.max(profile.longestStreak, longestConsecutiveRun(all)),
      lastActiveAt: Math.max(profile.lastActiveAt, now),
    },
    added: true,
  };
};
