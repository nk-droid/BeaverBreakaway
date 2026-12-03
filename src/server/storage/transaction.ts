import type { RedisPort, RedisTx } from '../../shared/contracts/platform.ts';

/**
 * Optimistic transactions (WATCH / MULTI / EXEC) with bounded retries.
 *
 * Usage (services/session.ts startRun and abandonRun are complete examples):
 *
 *   type Outcome = { kind: 'busy' } | { kind: 'done' };
 *   const result = await withTransaction<Outcome>(deps.redis, [Keys.active(userId)], async (attempt) => {
 *     // 1. Read current state through the plain port (after WATCH).
 *     const current = await deps.redis.get(Keys.active(userId));
 *     // 2a. Decide not to write: the watch is released, nothing is applied.
 *     if (current) return abort({ kind: 'busy' });
 *     // 2b. Or queue writes; they run inside MULTI and apply only on EXEC.
 *     return commit({ kind: 'done' }, async (tx) => {
 *       await tx.set(Keys.active(userId), runId);
 *     });
 *   }, { maxRetries: 3 });
 *
 *   switch (result.status) {
 *     case 'committed': // writes applied; result.value is the commit value
 *     case 'aborted':   // nothing written; result.value is the abort value
 *     case 'conflict':  // a watched key kept changing; nothing written.
 *                       // Map to VERIFICATION_BUSY or STORAGE_UNAVAILABLE.
 *   }
 *
 * Rules:
 *  - `attempt` runs once per try (at most maxRetries + 1 times), after
 *    WATCH. It must only read; it may be re-run, so it must not have side
 *    effects other than reads (IDs it generates are simply regenerated).
 *  - Writes go only in the `commit` callback, which receives the queued
 *    writer (no multi/exec/discard/unwatch: the helper owns the lifecycle).
 *  - On every early exit the helper releases the watch: `unwatch` after an
 *    abort or a throwing `attempt`, `discard` after MULTI when the writes
 *    callback or EXEC throws. Release failures are swallowed so the
 *    original outcome or error is what the caller sees.
 *  - Redis errors (including a failed EXEC) are rethrown, never reported
 *    as a conflict. A thrown EXEC may or may not have applied (lost
 *    response), so callers must make retries idempotent.
 *  - Keep transactions short and watch only the keys the decision depends
 *    on; never watch shared leaderboard keys for ordinary writes.
 */

/** The writes available inside MULTI. */
export type TxWriter = Omit<RedisTx, 'multi' | 'exec' | 'discard' | 'unwatch'>;

export type TxDecision<T> =
  | { kind: 'commit'; value: T; writes: (tx: TxWriter) => Promise<void> }
  | { kind: 'abort'; value: T };

/** Queue `writes` and return `value` once EXEC commits. */
export const commit = <T>(value: T, writes: (tx: TxWriter) => Promise<void>): TxDecision<T> => ({
  kind: 'commit',
  value,
  writes,
});

/** Write nothing and return `value`. */
export const abort = <T>(value: T): TxDecision<T> => ({ kind: 'abort', value });

export type TxResult<T> =
  | { status: 'committed'; value: T; attempts: number }
  | { status: 'aborted'; value: T; attempts: number }
  /** Every try lost a WATCH race; nothing was written. */
  | { status: 'conflict'; attempts: number };

export type TxOptions = {
  /** Retries after the first try when EXEC reports a conflict (total tries = maxRetries + 1). */
  maxRetries: number;
};

export const DEFAULT_TX_OPTIONS: TxOptions = { maxRetries: 3 };

const release = async (tx: RedisTx, how: 'unwatch' | 'discard'): Promise<void> => {
  try {
    await (how === 'unwatch' ? tx.unwatch() : tx.discard());
  } catch {
    // Best effort: the caller sees the original outcome or error.
  }
};

export const withTransaction = async <T>(
  redis: RedisPort,
  watchKeys: readonly string[],
  attempt: (attemptNumber: number) => Promise<TxDecision<T>>,
  options: TxOptions = DEFAULT_TX_OPTIONS
): Promise<TxResult<T>> => {
  if (watchKeys.length === 0) throw new Error('withTransaction needs at least one watched key');
  const tries = Math.max(0, Math.floor(options.maxRetries)) + 1;
  for (let n = 1; n <= tries; n += 1) {
    const tx = await redis.watch(...watchKeys);
    let decision: TxDecision<T>;
    try {
      decision = await attempt(n);
    } catch (error) {
      await release(tx, 'unwatch');
      throw error;
    }
    if (decision.kind === 'abort') {
      await release(tx, 'unwatch');
      return { status: 'aborted', value: decision.value, attempts: n };
    }
    let outcome: 'committed' | 'conflict';
    try {
      await tx.multi();
      await decision.writes(tx);
      outcome = await tx.exec();
    } catch (error) {
      await release(tx, 'discard');
      throw error;
    }
    if (outcome === 'committed') return { status: 'committed', value: decision.value, attempts: n };
  }
  return { status: 'conflict', attempts: tries };
};
