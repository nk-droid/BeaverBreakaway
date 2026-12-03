import type { ZMember } from '../../shared/contracts/platform.ts';
import { Keys } from '../../shared/contracts/storage.ts';

/**
 * Absolute expiry (D-011, L10). Every deadline is an absolute instant
 * derived from a governing time (a run's finish, a day's close), never
 * "now + TTL", so rewriting a record re-applies the same deadline and can
 * never extend retention.
 *
 * Each expiring key is also recorded in the cleanup index
 * `Keys.expiryIndex()` (sorted set, score = absolute expiry ms) so A50's
 * cleanup can find and verify expired application records without listing
 * Redis keys.
 *
 * Every helper accepts either the plain Redis port or a transaction's
 * queued writer (both have the same `expireAt`/`zAdd`/`set` shapes), so
 * they work inside `withTransaction` writes as well as outside.
 *
 * Only index keys that are never reused after their deadline (run records,
 * rate windows, day-scoped keys). A reused key such as `active:{userId}`
 * relies on its native TTL alone: if cleanup deleted it from a stale index
 * entry just after a new value was written, it would remove live state.
 */

export type ExpiryWriter = {
  expireAt(key: string, atMs: number): Promise<void>;
  zAdd(key: string, ...members: ZMember[]): Promise<void>;
};

export type ExpiringValueWriter = ExpiryWriter & {
  set(key: string, value: string, options?: { expireAtMs?: number }): Promise<unknown>;
};

const checkInstant = (atMs: number): void => {
  if (!Number.isSafeInteger(atMs) || atMs <= 0) throw new Error(`Not an absolute expiry instant: ${atMs}`);
};

/** Adds `key` to the cleanup index at `atMs` without touching its TTL. */
export const indexExpiry = async (redis: Pick<ExpiryWriter, 'zAdd'>, key: string, atMs: number): Promise<void> => {
  checkInstant(atMs);
  await redis.zAdd(Keys.expiryIndex(), { member: key, score: atMs });
};

/**
 * Sets an absolute expiry on `key` and indexes it. The key must exist (or
 * be written earlier in the same MULTI); Redis ignores EXPIRE on a missing
 * key. Inside a transaction both writes are queued and apply together.
 */
export const expireAtAbsolute = async (redis: ExpiryWriter, key: string, atMs: number): Promise<void> => {
  checkInstant(atMs);
  await redis.expireAt(key, atMs);
  await indexExpiry(redis, key, atMs);
};

/**
 * Writes a string value with an absolute expiry in one SET (a plain SET
 * would clear any previous TTL) and indexes it.
 */
export const setWithExpiry = async (
  redis: ExpiringValueWriter,
  key: string,
  value: string,
  atMs: number
): Promise<void> => {
  checkInstant(atMs);
  await redis.set(key, value, { expireAtMs: atMs });
  await indexExpiry(redis, key, atMs);
};
