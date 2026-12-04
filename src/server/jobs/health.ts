import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, type HealthEntry } from '../../shared/contracts/storage.ts';
import type { PublishResult, PublishStatus } from '../services/publication.ts';

/**
 * Owner: A50. The rolling `Keys.health()` hash: one entry per job or signal,
 * overwritten on each run. Details are categorized summaries (states, day
 * keys, post IDs, counts), never tokens, user identities or bodies.
 */

export type HealthJob =
  | 'publish-daily'
  | 'watchdog'
  | 'cleanup'
  | 'publication-reconcile'
  | 'install'
  | 'upgrade'
  | 'post-delete'
  | 'mod-action'
  | 'menu-post-daily'
  /** Today's publication as the watchdog last saw it. */
  | 'publication'
  /** Approved future queue depth. */
  | 'queue'
  /** Derived competition states for yesterday and today. */
  | 'finalize'
  /** Finished live rounds the watchdog scored and ranked (C7). */
  | 'live';

const DETAIL_MAX = 300;

/** Best effort: a failed health write is logged and never fails the job itself. */
export const recordHealth = async (deps: Deps, job: HealthJob, ok: boolean, detail: string): Promise<void> => {
  const entry: HealthEntry = { at: deps.clock.now(), ok, detail: detail.slice(0, DETAIL_MAX) };
  try {
    await deps.redis.hSet(Keys.health(), { [job]: JSON.stringify(entry) });
  } catch {
    deps.log.event({ action: 'health.write', status: 'error', error: `STORAGE_UNAVAILABLE: ${job}` });
  }
};

/** Outcomes that need no operator attention. */
const SETTLED: ReadonlySet<PublishStatus> = new Set(['published', 'existing', 'adopted', 'disabled', 'busy']);

export const publicationOk = (result: PublishResult): boolean => SETTLED.has(result.status);

/** One-line summary of a publication result for health and toasts. */
export const describePublication = (result: PublishResult): string =>
  [
    `${result.dayKey} ${result.status}`,
    result.state ? `state=${result.state}` : null,
    result.postId ? `post=${result.postId}` : null,
    result.duplicates.length > 0 ? `duplicates=${result.duplicates.length}` : null,
    result.detail ? `(${result.detail})` : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
