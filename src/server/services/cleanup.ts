import type { Deps } from '../../shared/contracts/platform.ts';
import { KEY_PREFIX, Keys, Retention } from '../../shared/contracts/storage.ts';
import { dayWindow, isDayKey } from '../../shared/contracts/time.ts';
import { abort, commit, withTransaction } from '../storage/index.ts';

/**
 * Owner: A50. Bounded, resumable cleanup of expired application records
 * (POSTING_AND_OPERATIONS.md "Scheduling"; ACCEPTANCE P12).
 *
 * A pass fixes a cutoff instant and walks `Keys.expiryIndex()` (score =
 * absolute expiry) up to it in small batches. Each member is deleted in a
 * transaction that watches the key and re-reads its index score, so a key
 * that was rewritten and re-indexed with a later deadline (live state) is
 * never deleted. Progress is saved in `Keys.cleanup()` after every batch; an
 * interrupted pass resumes with the same cutoff, and every step is
 * idempotent (deleting an already-missing key is a no-op).
 *
 * After the index is drained, the pass prunes the day-keyed hash indexes
 * (`days`, `queue`) and the audit and content indexes past their retention.
 */

export const CLEANUP_BATCH = 100;
export const CLEANUP_MAX_BATCHES = 10;
/** Stop starting new batches after this long; the next run resumes. */
export const CLEANUP_BUDGET_MS = 20_000;
/** Most hash fields / audit index entries pruned per pass. */
export const CLEANUP_PRUNE_LIMIT = 500;

/** Installation-lifetime records that must never be deleted even if indexed by mistake. */
const PROTECTED: ReadonlySet<string> = new Set([
  Keys.settings(),
  Keys.queue(),
  Keys.dayChallenge(),
  Keys.health(),
  Keys.expiryIndex(),
  Keys.cleanup(),
  Keys.auditIndex(),
  Keys.contentIndex(),
  Keys.probe(),
]);

export type CleanupCursor = {
  /** Upper bound (absolute expiry ms) of the current pass; fixed until the pass completes. */
  cutoff: number;
  startedAt: number;
  processed: number;
  deleted: number;
  /** Index entries dropped without deleting anything (protected or foreign keys, already gone). */
  unindexed: number;
  /** Entries left in place because they are live or contended. */
  kept: number;
  lastMember: string | null;
  updatedAt: number;
  completedAt: number | null;
  /** Day-index fields and audit index entries pruned when the pass completed. */
  pruned: number;
};

export type CleanupOptions = { batchSize?: number; maxBatches?: number; budgetMs?: number };

export type CleanupResult = { status: 'complete' | 'partial'; resumed: boolean; cursor: CleanupCursor };

type StoredCursor = Partial<CleanupCursor> & Pick<CleanupCursor, 'cutoff' | 'startedAt' | 'processed' | 'completedAt'>;

const isCursor = (value: unknown): value is StoredCursor => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(v.cutoff) &&
    Number.isSafeInteger(v.startedAt) &&
    Number.isSafeInteger(v.processed) &&
    (v.completedAt === null || Number.isSafeInteger(v.completedAt))
  );
};

export const readCleanupCursor = async (deps: Deps): Promise<CleanupCursor | null> => {
  const raw = await deps.redis.get(Keys.cleanup());
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return isCursor(value) ? { deleted: 0, unindexed: 0, kept: 0, lastMember: null, updatedAt: 0, pruned: 0, ...value } : null;
  } catch {
    return null;
  }
};

const saveCursor = (deps: Deps, cursor: CleanupCursor): Promise<boolean> =>
  deps.redis.set(Keys.cleanup(), JSON.stringify(cursor));

type MemberOutcome = 'deleted' | 'unindexed' | 'kept';

const expireMember = async (deps: Deps, member: string, cutoff: number): Promise<MemberOutcome> => {
  if (PROTECTED.has(member) || !member.startsWith(KEY_PREFIX)) {
    // Never delete: only drop the stray index entry.
    await deps.redis.zRem(Keys.expiryIndex(), [member]);
    return 'unindexed';
  }
  const result = await withTransaction<MemberOutcome>(deps.redis, [member], async () => {
    const score = await deps.redis.zScore(Keys.expiryIndex(), member);
    if (score === undefined) return abort('unindexed');
    // Re-indexed with a later deadline after this pass began: live state.
    if (score > cutoff) return abort('kept');
    return commit('deleted', async (tx) => {
      await tx.del(member);
      await tx.zRem(Keys.expiryIndex(), [member]);
    });
  });
  return result.status === 'conflict' ? 'kept' : result.value;
};

/** Day-keyed hash fields and audit index entries past retention. */
const pruneIndexes = async (deps: Deps, now: number): Promise<number> => {
  let pruned = 0;
  const pruneHash = async (key: string, retentionAfterCloseMs: number): Promise<void> => {
    const fields = Object.keys(await deps.redis.hGetAll(key))
      .filter((day) => isDayKey(day) && dayWindow(day).closesAt + retentionAfterCloseMs <= now)
      .slice(0, CLEANUP_PRUNE_LIMIT - pruned);
    if (fields.length === 0) return;
    await deps.redis.hDel(key, fields);
    pruned += fields.length;
  };
  await pruneHash(Keys.dayChallenge(), Retention.challengeAfterCloseMs);
  await pruneHash(Keys.queue(), Retention.contentMs);
  const pruneSortedSet = async (key: string, retentionMs: number): Promise<void> => {
    if (pruned >= CLEANUP_PRUNE_LIMIT) return;
    const stale = await deps.redis.zRangeByScore(key, 0, now - retentionMs, CLEANUP_PRUNE_LIMIT - pruned);
    if (stale.length === 0) return;
    await deps.redis.zRem(key, stale.map(({ member }) => member));
    pruned += stale.length;
  };
  await pruneSortedSet(Keys.auditIndex(), Retention.auditMs);
  await pruneSortedSet(Keys.contentIndex(), Retention.contentMs);
  return pruned;
};

/**
 * One bounded cleanup run. Returns 'partial' when it stopped on its batch or
 * time budget (the saved cursor resumes it); throws on storage failure after
 * saving whatever progress it made.
 */
export const runCleanup = async (deps: Deps, options: CleanupOptions = {}): Promise<CleanupResult> => {
  const batchSize = options.batchSize ?? CLEANUP_BATCH;
  const maxBatches = options.maxBatches ?? CLEANUP_MAX_BATCHES;
  const budgetMs = options.budgetMs ?? CLEANUP_BUDGET_MS;
  const started = deps.clock.now();

  const previous = await readCleanupCursor(deps);
  const resumed = previous !== null && previous.completedAt === null;
  let cursor: CleanupCursor =
    resumed && previous
      ? previous
      : {
          cutoff: started,
          startedAt: started,
          processed: 0,
          deleted: 0,
          unindexed: 0,
          kept: 0,
          lastMember: null,
          updatedAt: started,
          completedAt: null,
          pruned: 0,
        };
  if (!resumed) await saveCursor(deps, cursor);

  let drained = false;
  const skipped = new Set<string>();
  for (let batch = 0; batch < maxBatches && !drained && deps.clock.now() - started < budgetMs; batch += 1) {
    const limit = batchSize + skipped.size;
    const rows = await deps.redis.zRangeByScore(Keys.expiryIndex(), 0, cursor.cutoff, limit);
    const todo = rows.filter(({ member }) => !skipped.has(member)).slice(0, batchSize);
    // A short page means nothing else is due up to the cutoff.
    drained = rows.length < limit;
    try {
      for (const { member } of todo) {
        const outcome = await expireMember(deps, member, cursor.cutoff);
        if (outcome === 'kept') skipped.add(member);
        cursor = {
          ...cursor,
          processed: cursor.processed + 1,
          deleted: cursor.deleted + (outcome === 'deleted' ? 1 : 0),
          unindexed: cursor.unindexed + (outcome === 'unindexed' ? 1 : 0),
          kept: cursor.kept + (outcome === 'kept' ? 1 : 0),
          lastMember: member,
          updatedAt: deps.clock.now(),
        };
      }
    } finally {
      // Save progress even when a member fails; the next run resumes here.
      await saveCursor(deps, cursor).catch(() => false);
    }
  }

  if (!drained) return { status: 'partial', resumed, cursor };
  const now = deps.clock.now();
  cursor = { ...cursor, pruned: await pruneIndexes(deps, now), completedAt: now, updatedAt: now };
  await saveCursor(deps, cursor);
  return { status: 'complete', resumed, cursor };
};
