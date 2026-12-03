import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys } from '../../shared/contracts/storage.ts';
import type { DayKey } from '../../shared/contracts/time.ts';
import { rankInHistogram, readHistogram } from '../storage/ranking.ts';

/**
 * Owner: A31. A player's standing for one day, read by bootstrap (A30) and
 * results (A60). `best` is the player's ranked best (null when they have
 * none or are excluded), `rank` the competition rank (1 + players strictly
 * higher, from the score histogram) and `participants` the number of
 * ranked players. Read-only and cheap: three Redis reads.
 */
export type Standing = { best: number | null; rank: number | null; participants: number };

export const readStanding = async (deps: Deps, day: DayKey, userId: string | undefined): Promise<Standing> => {
  const [participants, score] = await Promise.all([
    deps.redis.zCard(Keys.leaderboard(day)),
    userId ? deps.redis.zScore(Keys.leaderboard(day), userId) : Promise.resolve(undefined),
  ]);
  if (score === undefined) return { best: null, rank: null, participants };
  return { best: score, rank: rankInHistogram(await readHistogram(deps, day), score), participants };
};
