import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, RATE_LIMITS } from '../../shared/contracts/storage.ts';
import { expireAtAbsolute } from './expiry.ts';

/**
 * Fixed-window request limits (RATE_LIMITS: 12 starts per 10 minutes, 6
 * submissions per minute, 20 live joins per 10 minutes, 8 live input
 * batches per second). Windows are aligned to multiples of windowMs
 * since the epoch; each window has its own counter key, expiring
 * absolutely at the window's end. A fixed window can admit up to twice the
 * limit across one boundary; these are defensive limits, not attempt caps.
 *
 * Every request counts, including ones later refused for another reason.
 */

export type RateKind = keyof typeof RATE_LIMITS;

/** Windows shorter than this rely on native TTL only (see consumeRateLimit). */
export const UNINDEXED_BELOW_MS = 60_000;

export type RateDecision = {
  allowed: boolean;
  /** Requests counted in this window, including this one. */
  count: number;
  /** When the current window ends (absolute ms). */
  resetAt: number;
  /** 0 when allowed; otherwise how long until the next window. */
  retryAfterMs: number;
};

export const rateWindow = (kind: RateKind, now: number): { start: number; end: number } => {
  const { windowMs } = RATE_LIMITS[kind];
  const start = Math.floor(now / windowMs) * windowMs;
  return { start, end: start + windowMs };
};

/** Counts one request for `userId` and says whether it is within the limit. */
export const consumeRateLimit = async (
  deps: Pick<Deps, 'redis'>,
  kind: RateKind,
  userId: string,
  now: number
): Promise<RateDecision> => {
  const { start, end } = rateWindow(kind, now);
  const key = Keys.rate(kind, userId, start);
  const count = await deps.redis.incrBy(key, 1);
  // Re-applied on every hit: idempotent, and it heals a counter whose first
  // expiry write was lost. Sub-minute windows (live inputs) are not put in
  // the cleanup index: one entry per player per second would swamp it, and
  // their native TTL removes them within the window.
  if (RATE_LIMITS[kind].windowMs < UNINDEXED_BELOW_MS) await deps.redis.expireAt(key, end);
  else await expireAtAbsolute(deps.redis, key, end);
  const allowed = count <= RATE_LIMITS[kind].max;
  return { allowed, count, resetAt: end, retryAfterMs: allowed ? 0 : end - now };
};
