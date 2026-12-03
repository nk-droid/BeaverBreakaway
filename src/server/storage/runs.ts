import { RUN_ID_PATTERN } from '../../shared/contracts/api.ts';
import { Keys, Retention, type RunRecord } from '../../shared/contracts/storage.ts';
import { PROCESSING_DEADLINE_MS } from '../../shared/contracts/time.ts';
import { setWithExpiry, type ExpiringValueWriter } from './expiry.ts';
import { readJson, reportCorrupt, type StoreDeps } from './json.ts';
import { isRunRecord } from './records.ts';

/**
 * Run records and the per-user active-run pointer.
 *
 * Retention (absolute, from the run's own schedule, so rewrites never
 * extend it):
 *  - `run:{runId}`     expires at finishAt + Retention.runAfterFinishMs and
 *                      is in the cleanup index;
 *  - `active:{userId}` expires at submitBy + PROCESSING_DEADLINE_MS. It is
 *                      reused across runs, so it is not indexed (see
 *                      expiry.ts).
 *
 * Writers take either the plain port or a transaction's queued writer.
 */

export const runExpiresAt = (run: Pick<RunRecord, 'finishAt'>): number =>
  run.finishAt + Retention.runAfterFinishMs;

export const activeExpiresAt = (run: Pick<RunRecord, 'submitBy'>): number =>
  run.submitBy + PROCESSING_DEADLINE_MS;

/** A run record; null when missing or corrupt (logged). */
export const readRun = async (deps: StoreDeps, runId: string): Promise<RunRecord | null> => {
  if (!RUN_ID_PATTERN.test(runId)) return null;
  const record = await readJson(deps, Keys.run(runId), 'run', isRunRecord, { runId });
  if (record && record.runId !== runId) {
    reportCorrupt(deps, 'run', 'runId does not match its key', { runId });
    return null;
  }
  return record;
};

/** Writes the full run record with its absolute expiry and indexes it. */
export const putRun = (writer: ExpiringValueWriter, run: RunRecord): Promise<void> =>
  setWithExpiry(writer, Keys.run(run.runId), JSON.stringify(run), runExpiresAt(run));

/** The caller's active run ID; null when absent or corrupt (logged). */
export const readActiveRunId = async (deps: StoreDeps, userId: string): Promise<string | null> => {
  const value = await deps.redis.get(Keys.active(userId));
  if (value === undefined) return null;
  if (!RUN_ID_PATTERN.test(value)) {
    reportCorrupt(deps, 'active pointer', 'not a run ID');
    return null;
  }
  return value;
};

/** Points the run's user at this run until its processing deadline. */
export const putActivePointer = async (writer: ExpiringValueWriter, run: RunRecord): Promise<void> => {
  await writer.set(Keys.active(run.userId), run.runId, { expireAtMs: activeExpiresAt(run) });
};
