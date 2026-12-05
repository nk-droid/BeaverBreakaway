import type {
  ApiError,
  ErrorCode,
  LeaderboardQuery,
  LeaderboardResponse,
  LeaderboardRow,
  VerifiedReceipt,
} from '../../shared/contracts/api.ts';
import type { RunSummary } from '../../shared/contracts/engine.ts';
import { LiveKeys } from '../../shared/contracts/live.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, LEADERBOARD_PAGE_SIZE, type RunRecord } from '../../shared/contracts/storage.ts';
import {
  addDays,
  competitionState,
  dayStartMs,
  dayWindow,
  isDayKey,
  isoOf,
  verificationDeadline,
  type DayKey,
} from '../../shared/contracts/time.ts';
import { ApiFailure, fail } from '../routes/http.ts';
import {
  abort,
  commit,
  expireAtAbsolute,
  histogramTotal,
  isExclusionActive,
  isGuestSeat,
  loadChallenge,
  newProfile,
  putBest,
  putProfile,
  putRun,
  queueExclusion,
  queueRankingRemove,
  queueRankingSet,
  rankInHistogram,
  readActiveRunId,
  readBest,
  readDayChallengeId,
  readExclusion,
  readExclusions,
  readHistogram,
  readProfile,
  readMatch,
  readRun,
  userDaysExpiresAt,
  withParticipationDay,
  withTransaction,
  type TxResult,
  type TxWriter,
} from '../storage/index.ts';
import { standInName } from './names.ts';
import { BUSY_RETRY_MS, UNAVAILABLE_MESSAGES, resolvePostChallenge } from './session.ts';

/**
 * Ranking service (A31): the atomic acceptance of a verified run, the
 * shared-rank leaderboard, moderator exclusions and the ranking invariant
 * report. Scores come only from the engine's RunSummary; nothing here
 * reads a score, user or day from a request.
 */

export const runError = (code: ErrorCode, message: string, retryAfterMs?: number): ApiError =>
  new ApiFailure(code, message, retryAfterMs).error;

/** Stored run errors. The exclusion message is deliberately neutral. */
export const RUN_ERRORS = {
  excluded: (): ApiError => runError('CONFLICT', "This round can't be added to this day's rankings."),
  voided: (): ApiError => runError('DAILY_CLOSED', UNAVAILABLE_MESSAGES.VOIDED),
  expired: (): ApiError =>
    runError('RUN_EXPIRED', 'This ranked round reached the server after its submission deadline. Your result stays as a local score.'),
  abandoned: (): ApiError => runError('RUN_EXPIRED', 'This ranked round was abandoned and can no longer be submitted.'),
  processingTimeout: (): ApiError => runError('RUN_EXPIRED', 'Verification did not finish within its time limit.'),
  unverifiable: (): ApiError => runError('INPUT_INVALID', 'This round could not be verified.'),
} as const;

// ------------------------------------------------------------ daily scores (solo and live)

/** One accepted result to record as a player's daily score. `sourceId` names its run or live slot. */
export type DailyScore = {
  day: DayKey;
  userId: string;
  sourceId: string;
  score: number;
  bestHaul: number;
  bridgesBuilt: number;
};

/** What recording a score would change, read inside the caller's transaction attempt. */
export type DailyScorePlan = {
  improved: boolean;
  personalBest: number;
  /** The score the player is currently ranked at (null when unranked). */
  rankedAt: number | null;
  participation: ReturnType<typeof withParticipationDay>;
  indexedDays: DayKey[];
};

/**
 * Reads the player's best, profile and userDays for `score`. The caller
 * must watch Keys.best, Keys.profile and Keys.userDays for the player.
 * Recording is monotone: an equal or lower score changes no ranking and a
 * repeated day adds no participation, so re-recording is a no-op (L03).
 */
export const planDailyScore = async (deps: Deps, score: DailyScore, now: number): Promise<DailyScorePlan> => {
  const best = await readBest(deps, score.day, score.userId);
  const improved = best === null || score.score > best.score;
  return {
    improved,
    personalBest: best === null ? score.score : Math.max(best.score, score.score),
    rankedAt: best !== null && !best.excluded ? best.score : null,
    participation: withParticipationDay((await readProfile(deps, score.userId)) ?? newProfile(score.userId, now), score.day, now),
    indexedDays: improved
      ? (await deps.redis.zRange(Keys.userDays(score.userId), 0, -1)).map((row) => row.member).filter((d) => isDayKey(d))
      : [],
  };
};

/**
 * Queues the plan's writes: on improvement only, the best record, ranking
 * set and histogram (new: +1; improved: -1 old, +1 new) and the userDays
 * index; the participation day once. Never touches another player's keys.
 */
export const queueDailyScore = async (
  tx: TxWriter,
  score: DailyScore,
  plan: DailyScorePlan,
  now: number
): Promise<void> => {
  const { day, userId } = score;
  if (plan.improved) {
    await putBest(tx, {
      userId,
      dayKey: day,
      score: score.score,
      runId: score.sourceId,
      acceptedAt: now,
      bestHaul: score.bestHaul,
      bridgesBuilt: score.bridgesBuilt,
      excluded: false,
    });
    await queueRankingSet(tx, day, userId, score.score, plan.rankedAt);
    const kept = plan.indexedDays.filter((d) => userDaysExpiresAt(d) > now);
    const dropped = plan.indexedDays.filter((d) => userDaysExpiresAt(d) <= now);
    await tx.zAdd(Keys.userDays(userId), { member: day, score: dayStartMs(day) });
    if (dropped.length > 0) await tx.zRem(Keys.userDays(userId), dropped);
    const newest = [...kept, day].sort().at(-1) ?? day;
    await expireAtAbsolute(tx, Keys.userDays(userId), userDaysExpiresAt(newest));
  }
  if (plan.participation.added) await putProfile(tx, plan.participation.profile);
};

// ------------------------------------------------------------ acceptance

export type AcceptOutcome =
  /** Written: the run is ACCEPTED with this receipt. */
  | { kind: 'accepted'; receipt: VerifiedReceipt }
  /** Written: the run is REJECTED with this error (deadline, exclusion or void). */
  | { kind: 'rejected'; error: ApiError }
  /** Nothing written: the run is no longer this VERIFYING claim (another request settled it). */
  | { kind: 'settled'; run: RunRecord | null };

/**
 * Accepts a verified run in one optimistic transaction. Watches only the
 * caller's own keys (run, best, profile, active pointer, userDays) plus the
 * day's moderator-written keys (exclusions, challenge) - never the shared
 * leaderboard or buckets (L08). In one EXEC it:
 *  - marks the run ACCEPTED with its receipt;
 *  - on improvement only (L01/L02), writes the best record, ranks the
 *    player and moves them between score buckets (new: +1; improved: -1
 *    old, +1 new), and indexes the day in userDays;
 *  - appends the day to the profile once (L05/R09);
 *  - clears the active pointer only if it still references this run.
 * A past processing deadline, an active exclusion or a voided day settles
 * the run REJECTED instead, changing no ranking.
 */
export const acceptVerifiedRun = async (
  deps: Deps,
  claimed: RunRecord,
  summary: RunSummary
): Promise<TxResult<AcceptOutcome>> => {
  const { runId, userId, dayKey: day } = claimed;
  return withTransaction<AcceptOutcome>(
    deps.redis,
    [
      Keys.run(runId),
      Keys.best(day, userId),
      Keys.profile(userId),
      Keys.active(userId),
      Keys.userDays(userId),
      Keys.exclusions(day),
      Keys.challenge(claimed.challengeId),
    ],
    async () => {
      const now = deps.clock.now();
      const run = await readRun(deps, runId);
      if (!run || run.userId !== userId || run.state !== 'VERIFYING' || run.inputHash !== claimed.inputHash) {
        return abort({ kind: 'settled', run });
      }
      const activeId = await readActiveRunId(deps, userId);
      const clearPointer = async (tx: Parameters<Parameters<typeof commit>[1]>[0]): Promise<void> => {
        if (activeId === runId) await tx.del(Keys.active(userId));
      };
      const reject = (error: ApiError) =>
        commit<AcceptOutcome>({ kind: 'rejected', error }, async (tx) => {
          await putRun(tx, { ...run, state: 'REJECTED', leaseOwner: null, leaseExpiresAt: null, error });
          await clearPointer(tx);
        });

      const deadline = verificationDeadline(run.firstReceivedAt ?? run.submitBy, dayWindow(day).finalizesAt);
      if (now > deadline) return reject(RUN_ERRORS.processingTimeout());
      if (isExclusionActive(await readExclusion(deps, day, userId))) return reject(RUN_ERRORS.excluded());
      const challenge = await loadChallenge(deps, run.challengeId);
      if (challenge.ok && challenge.record.voided) return reject(RUN_ERRORS.voided());

      const daily: DailyScore = {
        day,
        userId,
        sourceId: runId,
        score: summary.score,
        bestHaul: summary.bestHaul,
        bridgesBuilt: summary.bridgesBuilt,
      };
      const plan = await planDailyScore(deps, daily, now);
      const receipt: VerifiedReceipt = {
        runId,
        challengeId: run.challengeId,
        score: summary.score,
        bestHaul: summary.bestHaul,
        bridgesBuilt: summary.bridgesBuilt,
        spentLogs: summary.spentLogs,
        finalStateHash: summary.finalStateHash,
        inputHash: run.inputHash ?? '',
        acceptedAt: isoOf(now),
        personalBest: plan.personalBest,
        improved: plan.improved,
      };

      return commit<AcceptOutcome>({ kind: 'accepted', receipt }, async (tx) => {
        await putRun(tx, { ...run, state: 'ACCEPTED', receipt, leaseOwner: null, leaseExpiresAt: null, error: null });
        await queueDailyScore(tx, daily, plan, now);
        await clearPointer(tx);
      });
    }
  );
};

// ------------------------------------------------------------ live results (C7)

/** The BestRecord source ID for a live match slot; fits RUN_ID_PATTERN. */
export const liveSourceId = (matchId: string, slot: number): string => `live_${matchId}_s${slot}`;

export type LiveScoreOutcome =
  | { kind: 'recorded'; improved: boolean; personalBest: number }
  | { kind: 'unchanged'; personalBest: number }
  /** Not ranked: excluded player, voided day, final standings, the seat no longer belongs to the player (deleted), or a logged-out guest (D-046). */
  | { kind: 'skipped'; reason: 'excluded' | 'voided' | 'final' | 'deleted' | 'guest' };

/**
 * Records one live match slot's engine score as a daily result, through the
 * same best/histogram/participation machinery as a solo run. Keyed by
 * (matchId, slot) via `liveSourceId`; monotone, so concurrent or repeated
 * calls for the same slot never double-count. Watches only the player's own
 * keys, the day's moderator-written keys (L08) and, with `seat`, the match
 * record. An active exclusion, a voided day or a seat no longer the player's
 * records nothing; after the day's finalization nothing changes. A guest
 * seat ID (D-046) is refused before anything is read: guests are never ranked.
 */
export const recordLiveScore = async (
  deps: Deps,
  input: DailyScore & { challengeId: string; seat?: { matchId: string; slot: number } }
): Promise<TxResult<LiveScoreOutcome>> => {
  const { day, userId, seat } = input;
  if (isGuestSeat(userId)) return { status: 'aborted', value: { kind: 'skipped', reason: 'guest' }, attempts: 0 };
  return withTransaction<LiveScoreOutcome>(
    deps.redis,
    [
      Keys.best(day, userId),
      Keys.profile(userId),
      Keys.userDays(userId),
      Keys.exclusions(day),
      Keys.challenge(input.challengeId),
      ...(seat ? [LiveKeys.match(seat.matchId)] : []),
    ],
    async () => {
      const now = deps.clock.now();
      if (now > dayWindow(day).finalizesAt) return abort({ kind: 'skipped', reason: 'final' });
      // The seat must still be the player's: a deletion tombstones it (watched), so a
      // result landing after "delete my data" can never recreate a best record.
      if (seat && (await readMatch(deps, seat.matchId))?.slots[seat.slot]?.userId !== userId) {
        return abort({ kind: 'skipped', reason: 'deleted' });
      }
      if (isExclusionActive(await readExclusion(deps, day, userId))) return abort({ kind: 'skipped', reason: 'excluded' });
      const challenge = await loadChallenge(deps, input.challengeId);
      if (challenge.ok && challenge.record.voided) return abort({ kind: 'skipped', reason: 'voided' });
      const plan = await planDailyScore(deps, input, now);
      if (!plan.improved && !plan.participation.added) return abort({ kind: 'unchanged', personalBest: plan.personalBest });
      return commit<LiveScoreOutcome>({ kind: 'recorded', improved: plan.improved, personalBest: plan.personalBest }, (tx) =>
        queueDailyScore(tx, input, plan, now)
      );
    }
  );
};

// ------------------------------------------------------------ exclusions (A70 wires these)

export type ExclusionOutcome = {
  status: 'excluded' | 'already-excluded';
  /** The best score removed from the ranking, if the player was ranked. */
  removedScore: number | null;
};

export type RestoreOutcome = {
  status: 'restored' | 'not-excluded';
  /** The retained best score put back into the ranking, if any. */
  restoredScore: number | null;
};

const settleModeration = <T>(result: TxResult<T>, deps: Deps, action: string, day: DayKey): T => {
  if (result.status === 'conflict') {
    deps.log.event({ action, status: 'error', dayKey: day, error: 'transaction conflicts exhausted' });
    return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', BUSY_RETRY_MS);
  }
  return result.value;
};

/**
 * Excludes a player from one day's rankings (BACKEND "Leaderboard and
 * ties"): removes their best from the ranking set and its bucket, keeps
 * the best record (flagged excluded) for a later restore, and records a
 * private ExclusionRecord. Idempotent. Further ranked submissions for that
 * player and day are refused with a neutral message. The caller (A70)
 * authorizes the moderator and writes the audit record.
 */
export const excludePlayer = async (
  deps: Deps,
  day: DayKey,
  userId: string,
  reason: string,
  actor: string
): Promise<ExclusionOutcome> => {
  if (!isDayKey(day) || userId.length === 0) throw new Error('excludePlayer needs a day key and a user ID');
  const result = await withTransaction<ExclusionOutcome>(
    deps.redis,
    [Keys.best(day, userId), Keys.exclusions(day)],
    async () => {
      if (isExclusionActive(await readExclusion(deps, day, userId))) {
        return abort({ status: 'already-excluded', removedScore: null });
      }
      const best = await readBest(deps, day, userId);
      const ranked = best !== null && !best.excluded ? best : null;
      const at = deps.clock.now();
      return commit({ status: 'excluded', removedScore: ranked?.score ?? null }, async (tx) => {
        if (ranked) {
          await queueRankingRemove(tx, day, userId, ranked.score);
          await putBest(tx, { ...ranked, excluded: true });
        }
        await queueExclusion(tx, day, userId, { reason, by: actor, at, restoredAt: null });
      });
    }
  );
  const outcome = settleModeration(result, deps, 'ranking.exclude', day);
  deps.log.event({ action: outcome.status === 'excluded' ? 'ranking.exclude' : 'ranking.exclude.noop', status: 'ok', dayKey: day });
  return outcome;
};

/**
 * Lifts an active exclusion and reinstates the retained valid best, if any.
 * Idempotent. The restoring moderator is recorded by the caller's audit
 * record; the ExclusionRecord keeps who excluded and when it was restored.
 */
export const restorePlayer = async (deps: Deps, day: DayKey, userId: string, _actor: string): Promise<RestoreOutcome> => {
  if (!isDayKey(day) || userId.length === 0) throw new Error('restorePlayer needs a day key and a user ID');
  const result = await withTransaction<RestoreOutcome>(
    deps.redis,
    [Keys.best(day, userId), Keys.exclusions(day)],
    async () => {
      const exclusion = await readExclusion(deps, day, userId);
      if (!exclusion || !isExclusionActive(exclusion)) return abort({ status: 'not-excluded', restoredScore: null });
      const best = await readBest(deps, day, userId);
      const retained = best !== null && best.excluded ? best : null;
      const at = deps.clock.now();
      return commit({ status: 'restored', restoredScore: retained?.score ?? null }, async (tx) => {
        if (retained) {
          await putBest(tx, { ...retained, excluded: false });
          await queueRankingSet(tx, day, userId, retained.score, null);
        }
        await queueExclusion(tx, day, userId, { ...exclusion, restoredAt: at });
      });
    }
  );
  const outcome = settleModeration(result, deps, 'ranking.restore', day);
  deps.log.event({ action: outcome.status === 'restored' ? 'ranking.restore' : 'ranking.restore.noop', status: 'ok', dayKey: day });
  return outcome;
};

// ------------------------------------------------------------ invariants

export type RankingReport = {
  ok: boolean;
  /** Human-readable problems; never contain user IDs. */
  problems: string[];
  /** Members of the ranking set. */
  participants: number;
  /** Sum of the histogram's counts. */
  histogramTotal: number;
};

/**
 * Compares the day's best records, ranking set, score histogram and
 * exclusions (ACCEPTANCE "Concurrency and leaderboard cases"). Reads every
 * ranked player's best record, so it is O(participants): for moderator
 * diagnostics and tests, not for player requests.
 */
export const checkRankingInvariants = async (deps: Deps, day: DayKey): Promise<RankingReport> => {
  const problems: string[] = [];
  const members = await deps.redis.zRange(Keys.leaderboard(day), 0, -1);
  const rawBuckets = await deps.redis.hGetAll(Keys.buckets(day));
  const histogram = await readHistogram(deps, day);
  const exclusions = await readExclusions(deps, day);

  const expected = new Map<number, number>();
  let index = 0;
  for (const { member, score } of members) {
    index += 1;
    expected.set(score, (expected.get(score) ?? 0) + 1);
    const best = await readBest(deps, day, member);
    if (!best) problems.push(`ranked player #${index} has no best record`);
    else if (best.excluded) problems.push(`ranked player #${index} has an excluded best record`);
    else if (best.score !== score) problems.push(`ranked player #${index} is ranked at ${score} but their best is ${best.score}`);
    if (isExclusionActive(exclusions.get(member) ?? null)) problems.push(`ranked player #${index} is excluded`);
  }
  for (const [field, value] of Object.entries(rawBuckets)) {
    if (Number(value) < 0) problems.push(`bucket ${field} has a negative count ${value}`);
  }
  for (const score of new Set([...expected.keys(), ...histogram.keys()])) {
    const want = expected.get(score) ?? 0;
    const have = histogram.get(score) ?? 0;
    if (want !== have) problems.push(`bucket ${score} counts ${have} but ${want} ranked players have that best`);
  }
  let excludedIndex = 0;
  for (const [userId, record] of exclusions) {
    excludedIndex += 1;
    if (!isExclusionActive(record)) continue;
    const best = await readBest(deps, day, userId);
    if (best && !best.excluded) problems.push(`excluded player #${excludedIndex} has an unflagged best record`);
  }
  const total = histogramTotal(histogram);
  if (total !== members.length) problems.push(`histogram counts ${total} players but ${members.length} are ranked`);
  return { ok: problems.length === 0, problems, participants: members.length, histogramTotal: total };
};

// ------------------------------------------------------------ leaderboard

/** The account's Reddit name, or its stand-in for the day when the lookup fails (D-045, L07). */
const nameOf = async (deps: Deps, day: DayKey, userId: string): Promise<string> => {
  try {
    const name = await deps.reddit.displayName(userId);
    return name && name.trim().length > 0 ? name : standInName(day, userId);
  } catch {
    return standInName(day, userId);
  }
};

const PAGE_PATTERN = /^[1-9][0-9]{0,5}$/;

/**
 * Validates the leaderboard query (D-025): `page` is a 1-based integer
 * (default 1), `day` a day key or absent. Whether `day` is allowed depends
 * on the trusted post and is checked by readLeaderboard.
 */
export const parseLeaderboardQuery = (page: string | undefined, day: string | undefined): LeaderboardQuery => {
  if (page !== undefined && !PAGE_PATTERN.test(page)) return fail('INPUT_INVALID', 'page must be a whole number from 1');
  if (day !== undefined && !isDayKey(day)) return fail('INPUT_INVALID', 'day must be a date like 2026-12-05');
  return { page: page === undefined ? 1 : Number(page), day: day ?? null };
};

/**
 * GET /api/leaderboard?page=N&day=YYYY-MM-DD. The day defaults to the
 * trusted post's own day; `day` may only name that day or an earlier day
 * with a frozen challenge (read-only history, D-025), anything else is
 * INPUT_INVALID. Pages are 1-based, 25 rows each. Ranks come from the
 * histogram (1 + players strictly higher), so tied players share a rank on
 * every page (L04, L09). Names are resolved at read time; an unresolvable
 * account shows the day's stand-in name (D-045) and never its ID (L07).
 */
export const readLeaderboard = async (deps: Deps, query: LeaderboardQuery): Promise<LeaderboardResponse> => {
  const resolved = await resolvePostChallenge(deps);
  if (!resolved.challenge) {
    return fail('CHALLENGE_UNAVAILABLE', resolved.unavailable?.message ?? UNAVAILABLE_MESSAGES.NO_CHALLENGE);
  }
  let challenge = resolved.challenge;
  if (query.day !== null && query.day !== challenge.manifest.dayKey) {
    const challengeId = query.day < challenge.manifest.dayKey ? await readDayChallengeId(deps, query.day) : null;
    if (!challengeId) return fail('INPUT_INVALID', 'That day has no leaderboard to show from this post.');
    const loaded = await loadChallenge(deps, challengeId);
    if (!loaded.ok || loaded.record.manifest.dayKey !== query.day) {
      return fail('CHALLENGE_UNAVAILABLE', UNAVAILABLE_MESSAGES[loaded.ok ? 'MANIFEST_INVALID' : loaded.reason]);
    }
    challenge = loaded.record;
  }
  const page = query.page;
  const { manifest, voided } = challenge;
  const day = manifest.dayKey;
  const now = deps.clock.now();
  const userId = deps.context().userId || undefined;

  const [participants, histogram, myScore, previousChallenge] = await Promise.all([
    deps.redis.zCard(Keys.leaderboard(day)),
    readHistogram(deps, day),
    userId ? deps.redis.zScore(Keys.leaderboard(day), userId) : Promise.resolve(undefined),
    readDayChallengeId(deps, addDays(day, -1)),
  ]);
  const start = (page - 1) * LEADERBOARD_PAGE_SIZE;
  const slice =
    start < participants
      ? await deps.redis.zRange(Keys.leaderboard(day), start, start + LEADERBOARD_PAGE_SIZE - 1, { reverse: true })
      : [];
  const rows: LeaderboardRow[] = await Promise.all(
    slice.map(async ({ member, score }) => ({
      rank: rankInHistogram(histogram, score),
      displayName: await nameOf(deps, day, member),
      score,
      isMe: member === userId,
    }))
  );
  return {
    dayKey: day,
    challengeId: manifest.challengeId,
    competition: competitionState(now, dayWindow(day), voided !== null),
    participants,
    page,
    pageSize: LEADERBOARD_PAGE_SIZE,
    pages: Math.max(1, Math.ceil(participants / LEADERBOARD_PAGE_SIZE)),
    rows,
    me: myScore === undefined ? null : { rank: rankInHistogram(histogram, myScore), score: myScore },
    generatedAt: isoOf(now),
    previousDay: previousChallenge ? addDays(day, -1) : null,
  };
};
