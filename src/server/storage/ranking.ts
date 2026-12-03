import type { RedisTx } from '../../shared/contracts/platform.ts';
import { Keys, Retention, type BestRecord, type ExclusionRecord } from '../../shared/contracts/storage.ts';
import { dayWindow, type DayKey } from '../../shared/contracts/time.ts';
import { expireAtAbsolute, setWithExpiry, type ExpiringValueWriter } from './expiry.ts';
import { decodeJson, readJson, reportCorrupt, type StoreDeps } from './json.ts';
import { isBestRecord, isExclusionRecord } from './records.ts';

/**
 * Daily rankings (BACKEND "Leaderboard and ties"):
 *  - `best:{day}:{user}`  each player's best accepted score (BestRecord);
 *  - `lb:{day}`           sorted set user -> best score, ranked players only;
 *  - `buckets:{day}`      hash String(score) -> number of ranked players
 *                         whose best is that score (the histogram that gives
 *                         competition ranks: 1 + players strictly higher);
 *  - `exclusions:{day}`   hash user -> private ExclusionRecord.
 *
 * Invariant: a player is in `lb` with score s and counted once in bucket s
 * exactly when their best record exists and is not excluded. Every writer
 * changes all three inside one transaction.
 *
 * Retention is absolute from the day's close, so repeated updates never
 * extend it (L10).
 */

export const bestExpiresAt = (day: DayKey): number => dayWindow(day).closesAt + Retention.bestAfterCloseMs;
export const leaderboardExpiresAt = (day: DayKey): number =>
  dayWindow(day).closesAt + Retention.leaderboardAfterCloseMs;
/** Moderation records are kept as long as the best records they govern. */
export const exclusionsExpiresAt = (day: DayKey): number => bestExpiresAt(day);

/** Writes that run inside a transaction (or directly, in tests). */
export type RankingWriter = ExpiringValueWriter & Pick<RedisTx, 'zRem' | 'hIncrBy' | 'hSet'>;

// ------------------------------------------------------------ best records

/** The player's best for the day; null when missing or corrupt (logged). */
export const readBest = async (deps: StoreDeps, day: DayKey, userId: string): Promise<BestRecord | null> => {
  const record = await readJson(deps, Keys.best(day, userId), 'best', isBestRecord, { dayKey: day });
  if (record && (record.userId !== userId || record.dayKey !== day)) {
    reportCorrupt(deps, 'best', 'user or day does not match its key', { dayKey: day });
    return null;
  }
  return record;
};

export const putBest = (writer: ExpiringValueWriter, best: BestRecord): Promise<void> =>
  setWithExpiry(writer, Keys.best(best.dayKey, best.userId), JSON.stringify(best), bestExpiresAt(best.dayKey));

// ------------------------------------------------------------ histogram

/** score -> ranked players with that best. Zero and invalid fields are dropped (invalid ones logged). */
export type Histogram = ReadonlyMap<number, number>;

export const readHistogram = async (deps: StoreDeps, day: DayKey): Promise<Histogram> => {
  const raw = await deps.redis.hGetAll(Keys.buckets(day));
  const histogram = new Map<number, number>();
  for (const [field, value] of Object.entries(raw)) {
    const score = Number(field);
    const count = Number(value);
    if (!Number.isSafeInteger(score) || score < 0 || String(score) !== field || !Number.isSafeInteger(count)) {
      reportCorrupt(deps, 'score bucket', 'not an integer score and count', { dayKey: day });
      continue;
    }
    if (count !== 0) histogram.set(score, count);
  }
  return histogram;
};

/** Competition rank: 1 + the number of ranked players with a strictly higher best. */
export const rankInHistogram = (histogram: Histogram, score: number): number => {
  let higher = 0;
  for (const [bucket, count] of histogram) if (bucket > score && count > 0) higher += count;
  return 1 + higher;
};

export const histogramTotal = (histogram: Histogram): number => {
  let total = 0;
  for (const count of histogram.values()) total += count;
  return total;
};

// ------------------------------------------------------------ ranking membership

/**
 * Ranks `userId` at `score` for the day. `previous` is the score they are
 * currently ranked at (null if unranked): its bucket is decremented. Leaves
 * zero-count bucket fields in place; readers ignore them.
 */
export const queueRankingSet = async (
  tx: RankingWriter,
  day: DayKey,
  userId: string,
  score: number,
  previous: number | null
): Promise<void> => {
  await tx.zAdd(Keys.leaderboard(day), { member: userId, score });
  if (previous !== null) await tx.hIncrBy(Keys.buckets(day), String(previous), -1);
  await tx.hIncrBy(Keys.buckets(day), String(score), 1);
  await expireAtAbsolute(tx, Keys.leaderboard(day), leaderboardExpiresAt(day));
  await expireAtAbsolute(tx, Keys.buckets(day), leaderboardExpiresAt(day));
};

/** Removes a ranked player (currently ranked at `score`) from the day's ranking. */
export const queueRankingRemove = async (tx: RankingWriter, day: DayKey, userId: string, score: number): Promise<void> => {
  await tx.zRem(Keys.leaderboard(day), [userId]);
  await tx.hIncrBy(Keys.buckets(day), String(score), -1);
};

// ------------------------------------------------------------ exclusions

export const readExclusion = async (deps: StoreDeps, day: DayKey, userId: string): Promise<ExclusionRecord | null> => {
  const raw = await deps.redis.hGet(Keys.exclusions(day), userId);
  return raw === undefined ? null : decodeJson(deps, raw, 'exclusion', isExclusionRecord, { dayKey: day });
};

/** Every valid exclusion record for the day, by user. */
export const readExclusions = async (deps: StoreDeps, day: DayKey): Promise<Map<string, ExclusionRecord>> => {
  const raw = await deps.redis.hGetAll(Keys.exclusions(day));
  const records = new Map<string, ExclusionRecord>();
  for (const [userId, value] of Object.entries(raw)) {
    const record = decodeJson(deps, value, 'exclusion', isExclusionRecord, { dayKey: day });
    if (record) records.set(userId, record);
  }
  return records;
};

export const isExclusionActive = (record: ExclusionRecord | null): boolean =>
  record !== null && record.restoredAt === null;

export const queueExclusion = async (
  tx: RankingWriter,
  day: DayKey,
  userId: string,
  record: ExclusionRecord
): Promise<void> => {
  await tx.hSet(Keys.exclusions(day), { [userId]: JSON.stringify(record) });
  await expireAtAbsolute(tx, Keys.exclusions(day), exclusionsExpiresAt(day));
};
