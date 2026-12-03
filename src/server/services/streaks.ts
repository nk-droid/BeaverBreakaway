import type { StreakView } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import type { DayKey } from '../../shared/contracts/time.ts';

/**
 * Owner: A60. Current and longest streak derived from the profile's
 * participation days as of `today`. Until A60 lands it reports none.
 */
export const readStreak = async (_deps: Deps, _userId: string, _today: DayKey): Promise<StreakView | null> => null;
