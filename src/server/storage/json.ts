import type { Deps, LogEvent } from '../../shared/contracts/platform.ts';

/**
 * JSON values in Redis are untrusted on read: an older schema, a partial
 * write or a manual edit must never reach game logic. Every repository
 * decodes through here.
 */

/** What a repository needs: the Redis port and a log for corrupt records. */
export type StoreDeps = Pick<Deps, 'redis' | 'log'>;

/** A runtime shape check for one record kind. */
export type Guard<T> = (value: unknown) => value is T;

/** Non-identifying context for a corrupt-record log line. */
export type RecordContext = Pick<LogEvent, 'dayKey' | 'runId' | 'contentHash'>;

/**
 * Logs a corrupt record by kind only. Keys are never logged because some
 * contain a user ID (`active:{userId}`); values are never logged either.
 */
export const reportCorrupt = (
  deps: Pick<Deps, 'log'>,
  kind: string,
  detail: string,
  context: RecordContext = {}
): void => {
  deps.log.event({ action: 'storage.read', status: 'warn', ...context, error: `corrupt ${kind}: ${detail}` });
};

/** Parses a stored JSON string; null (and a log line) when it is not JSON or fails `guard`. */
export const decodeJson = <T>(
  deps: Pick<Deps, 'log'>,
  raw: string,
  kind: string,
  guard: Guard<T>,
  context: RecordContext = {}
): T | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    reportCorrupt(deps, kind, 'not JSON', context);
    return null;
  }
  if (!guard(value)) {
    reportCorrupt(deps, kind, 'invalid shape', context);
    return null;
  }
  return value;
};

/**
 * Reads and validates a JSON record. A missing key and a corrupt value
 * both return null, so a corrupt record is treated exactly like a missing
 * one; the corrupt case is also logged. Redis failures throw.
 */
export const readJson = async <T>(
  deps: StoreDeps,
  key: string,
  kind: string,
  guard: Guard<T>,
  context: RecordContext = {}
): Promise<T | null> => {
  const raw = await deps.redis.get(key);
  return raw === undefined ? null : decodeJson(deps, raw, kind, guard, context);
};
