import { RUN_ID_PATTERN, type ProfileDeleteRequest, type ProfileDeleteResponse } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, RATE_LIMITS } from '../../shared/contracts/storage.ts';
import { isDayKey, type DayKey } from '../../shared/contracts/time.ts';
import { fail, requireUser } from '../routes/http.ts';
import {
  abort,
  commit,
  queueRankingRemove,
  readProfile,
  rateWindow,
  readRun,
  withTransaction,
  type RateKind,
  type TxResult,
} from '../storage/index.ts';
import { forgetLivePlayer } from './live.ts';
import { BUSY_RETRY_MS } from './session.ts';

/**
 * Player data deletion (A60 server half; BACKEND "Privacy and failure
 * handling"). POST /api/profile/delete removes, for the signed-in caller:
 *  - the active run pointer and the run it points at (so an in-flight
 *    verification cannot recreate data afterwards);
 *  - for every day in the userDays index (plus any day still listed in the
 *    profile): the best record, ranking membership and score bucket (one
 *    transaction per day, so rankings stay consistent), and the diagnostic
 *    replay sample;
 *  - the profile and the userDays index itself;
 *  - the player's current rate-limit counters;
 *  - live play (C7): the current-match pointer, and in every retained match
 *    the player's seat (freed in the lobby, otherwise tombstoned to "Deleted
 *    player" keeping its slot, inputs and score so other players' standings
 *    stay the same), then the per-user match index. Stored live results hold
 *    no names. Live seats are handled before the days, so a match result
 *    landing later can never recreate a best record.
 * Their cleanup-index entries (whose member names contain the user ID) are
 * removed with them.
 *
 * Batches and progress: each day is one idempotent transaction that also
 * removes the day from userDays, so the index is the durable progress
 * marker. One request handles at most DELETE_DAYS_PER_REQUEST days; the
 * profile and index go last, only once no day remains. An interrupted or
 * partial run answers pendingCleanup: true (or a retryable error) and a
 * repeat request resumes where it stopped.
 *
 * Kept on purpose (minimal abuse records): moderator ExclusionRecords, so a
 * player cannot delete and return to dodge an exclusion (they expire 30
 * days after the day's close). Settled run records other than the active
 * one are not indexed per user; they expire 24 hours after their finish.
 */

export const DELETE_DAYS_PER_REQUEST = 60;

/** Exactly `{ "confirm": "DELETE" }`. */
export const parseProfileDeleteRequest = (body: unknown): ProfileDeleteRequest => {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).join(',') !== 'confirm' ||
    (body as ProfileDeleteRequest).confirm !== 'DELETE'
  ) {
    return fail('INPUT_INVALID', 'Confirm deletion with exactly { "confirm": "DELETE" }');
  }
  return { confirm: 'DELETE' };
};

const settled = <T>(result: TxResult<T>, deps: Deps): T => {
  if (result.status === 'conflict') {
    deps.log.event({ action: 'profile.delete', status: 'error', error: 'transaction conflicts exhausted' });
    return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', BUSY_RETRY_MS);
  }
  return result.value;
};

/** The player's rate-limit counters: only each kind's current window can still exist. */
const forgetRateCounters = async (deps: Deps, userId: string): Promise<void> => {
  const now = deps.clock.now();
  const keys = (Object.keys(RATE_LIMITS) as RateKind[]).map((kind) => Keys.rate(kind, userId, rateWindow(kind, now).start));
  await deps.redis.del(...keys);
  await deps.redis.zRem(Keys.expiryIndex(), keys);
};

/** Removes the active pointer and the caller's run it points at. */
const stopActiveRun = async (deps: Deps, userId: string): Promise<void> => {
  const result = await withTransaction(deps.redis, [Keys.active(userId)], async () => {
    const pointer = await deps.redis.get(Keys.active(userId));
    if (pointer === undefined) return abort(null);
    const run = RUN_ID_PATTERN.test(pointer) ? await readRun(deps, pointer) : null;
    return commit(null, async (tx) => {
      await tx.del(Keys.active(userId));
      if (run && run.userId === userId) {
        await tx.del(Keys.run(run.runId));
        await tx.zRem(Keys.expiryIndex(), [Keys.run(run.runId)]);
      }
    });
  });
  settled(result, deps);
};

/**
 * Removes one day's personal data. Ranking membership is read from the
 * day's ranking set itself, so a missing or corrupt best record cannot
 * leave a stray member or bucket count. Watching the best key is enough:
 * every writer of this player's ranking membership (acceptance, exclusion,
 * restore) also writes it.
 */
const removeDay = async (deps: Deps, userId: string, day: DayKey): Promise<void> => {
  const result = await withTransaction(deps.redis, [Keys.best(day, userId)], async () => {
    const ranked = await deps.redis.zScore(Keys.leaderboard(day), userId);
    return commit(null, async (tx) => {
      if (ranked !== undefined) await queueRankingRemove(tx, day, userId, ranked);
      await tx.del(Keys.best(day, userId), Keys.replay(day, userId));
      await tx.zRem(Keys.expiryIndex(), [Keys.best(day, userId), Keys.replay(day, userId)]);
      await tx.zRem(Keys.userDays(userId), [day]);
    });
  });
  settled(result, deps);
};

/** Removes the profile and the userDays index once no day remains. */
const removeProfile = async (deps: Deps, userId: string): Promise<boolean> => {
  const result = await withTransaction(deps.redis, [Keys.profile(userId), Keys.userDays(userId)], async () => {
    if ((await deps.redis.zCard(Keys.userDays(userId))) > 0) return abort(false);
    return commit(true, async (tx) => {
      await tx.del(Keys.profile(userId), Keys.userDays(userId));
      await tx.zRem(Keys.expiryIndex(), [Keys.profile(userId), Keys.userDays(userId)]);
    });
  });
  return settled(result, deps);
};

export type DeletionProgress = { daysRemoved: number; daysRemaining: number; complete: boolean };

/** Deletes up to `maxDays` days of the player's data, then the profile if nothing remains. Idempotent. */
export const deletePlayerData = async (
  deps: Deps,
  userId: string,
  maxDays = DELETE_DAYS_PER_REQUEST
): Promise<DeletionProgress> => {
  await stopActiveRun(deps, userId);
  await forgetRateCounters(deps, userId);
  const live = await forgetLivePlayer(deps, userId);
  // The userDays index is the work list and the durable progress marker.
  const members = (await deps.redis.zRange(Keys.userDays(userId), 0, -1)).map((row) => row.member);
  const days = members.filter((day) => isDayKey(day)).sort();
  const batch = days.slice(0, Math.max(0, maxDays));
  for (const day of batch) await removeDay(deps, userId, day);
  const daysRemaining = days.length - batch.length;
  if (daysRemaining > 0) return { daysRemoved: batch.length, daysRemaining, complete: false };
  if (live.remaining > 0) return { daysRemoved: batch.length, daysRemaining: 0, complete: false };

  // Safety sweep before the profile goes: a day the profile lists whose best
  // record survived outside the index (at most PROFILE_DAYS_KEPT reads).
  const stray = ((await readProfile(deps, userId))?.days ?? []).filter((day) => isDayKey(day) && !batch.includes(day));
  const bests = stray.length > 0 ? await deps.redis.mGet(stray.map((day) => Keys.best(day, userId))) : [];
  let swept = 0;
  for (const [i, day] of stray.entries()) {
    if (bests[i] === undefined) continue;
    await removeDay(deps, userId, day);
    swept += 1;
  }
  const complete = await removeProfile(deps, userId);
  return { daysRemoved: batch.length + swept, daysRemaining: 0, complete };
};

/** POST /api/profile/delete. Signed-in only; the body must confirm. */
export const deleteProfile = async (deps: Deps, body: unknown): Promise<ProfileDeleteResponse> => {
  const { userId } = requireUser(deps);
  parseProfileDeleteRequest(body);
  const progress = await deletePlayerData(deps, userId);
  deps.log.event({ action: progress.complete ? 'profile.delete' : 'profile.delete.partial', status: 'ok' });
  return { deleted: true, pendingCleanup: !progress.complete };
};
