import type { Deps } from '../../shared/contracts/platform.ts';
import type { DayKey } from '../../shared/contracts/time.ts';

/**
 * Owner: A31. A player's standing for one day, read by bootstrap (A30) and
 * results (A60). Rank is competition rank (1 + players strictly higher),
 * from the score histogram. Until A31 lands it reports no standing.
 */
export type Standing = { best: number | null; rank: number | null; participants: number };

export const readStanding = async (_deps: Deps, _day: DayKey, _userId: string | undefined): Promise<Standing> => ({
  best: null,
  rank: null,
  participants: 0,
});
