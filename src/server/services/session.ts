import {
  INPUT_SAMPLES,
  RUN_ID_PATTERN,
  type AbandonRequest,
  type AbandonResponse,
  type PostKind,
  type RunStartResponse,
  type RunStatusResponse,
  type UnavailableReason,
} from '../../shared/contracts/api.ts';
import { parsePostData, type DailyPostData } from '../../shared/contracts/manifest.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, type ChallengeRecord, type PostRecord, type RunRecord } from '../../shared/contracts/storage.ts';
import {
  canStartRanked,
  competitionState,
  dayWindow,
  isoOf,
  runWindow,
  verificationDeadline,
} from '../../shared/contracts/time.ts';
import { fail, requireUser } from '../routes/http.ts';
import { loadChallenge, readPost } from '../storage/challenges.ts';
import { consumeRateLimit } from '../storage/rate.ts';
import { putActivePointer, putRun, readActiveRunId, readRun } from '../storage/runs.ts';
import { abort, commit, withTransaction } from '../storage/transaction.ts';

/**
 * Ranked session service (A30): binds a request to its trusted post and
 * frozen challenge, issues ranked runs (one active run per user), and
 * abandons them. Identity comes only from deps.context(); nothing here
 * reads a user ID, post, day or challenge from a request body.
 */

/** Suggested client back-off when a transaction keeps losing WATCH races. */
export const BUSY_RETRY_MS = 1_000;

// ------------------------------------------------------------ post binding

export const UNAVAILABLE_MESSAGES: Readonly<Record<UnavailableReason, string>> = {
  NO_CHALLENGE: 'This post has no daily challenge.',
  MANIFEST_MISSING: "This day's challenge could not be found, so it can't be played here.",
  MANIFEST_INVALID: "This day's challenge failed its integrity check, so it can't be played here.",
  RULES_UNSUPPORTED: 'This challenge uses game rules this version can no longer run.',
  VOIDED: "Moderators voided this day's competition. Its results are not ranked.",
  NOT_CANONICAL: "This isn't the official post for this daily challenge.",
  STORAGE_UNAVAILABLE: 'The game service is unavailable right now. Try again shortly.',
};

export const unavailableOf = (reason: UnavailableReason): { reason: UnavailableReason; message: string } => ({
  reason,
  message: UNAVAILABLE_MESSAGES[reason],
});

export type PostResolution = {
  /** The current post; null when the request has no post. */
  post: { postId: string; kind: PostKind; canonical: boolean } | null;
  /** The post's own frozen challenge, when it loaded and matches the post (also when voided). */
  challenge: ChallengeRecord | null;
  /** Why the post's challenge cannot be played; null when it can. */
  unavailable: { reason: UnavailableReason; message: string } | null;
  /** Challenge IDs this post refers to, excluded from practice alternatives. */
  referencedChallengeIds: string[];
};

type Reference = Pick<DailyPostData, 'challengeId' | 'dayKey' | 'contentHash' | 'rulesVersion'>;

const sameReference = (a: Reference, b: Reference): boolean =>
  a.challengeId === b.challengeId &&
  a.dayKey === b.dayKey &&
  a.contentHash === b.contentHash &&
  a.rulesVersion === b.rulesVersion;

/** Why a stored post record is not the canonical binding for this request, or null. */
const nonCanonicalCause = (record: PostRecord, postData: DailyPostData | null): string | null => {
  if (!record.canonical) return 'duplicate post';
  if (record.removedAt !== null) return 'removed post';
  if (!postData) return 'post data is not a daily reference';
  if (!sameReference(record, postData)) return 'post data does not match the stored reference';
  return null;
};

/**
 * Resolves the request's post to its own frozen challenge (DAILY "Freeze
 * and loading"). The post ID comes only from trusted context; the stored
 * post record is compared with the platform's post data, and the manifest
 * is revalidated on every load. Nothing is ever substituted: a failure
 * yields `unavailable`. Redis failures throw.
 */
export const resolvePostChallenge = async (deps: Deps): Promise<PostResolution> => {
  const ctx = deps.context();
  const postId = ctx.postId;
  if (!postId) return { post: null, challenge: null, unavailable: unavailableOf('NO_CHALLENGE'), referencedChallengeIds: [] };

  const postData = parsePostData(ctx.postData);
  const record = await readPost(deps, postId);
  const referencedChallengeIds = [...new Set([record?.challengeId, postData?.challengeId])].filter(
    (id): id is string => id !== undefined
  );
  const kind: PostKind = record || postData ? 'daily' : 'other';
  const result = (
    canonical: boolean,
    challenge: ChallengeRecord | null,
    reason: UnavailableReason | null
  ): PostResolution => ({
    post: { postId, kind, canonical },
    challenge,
    unavailable: reason ? unavailableOf(reason) : null,
    referencedChallengeIds,
  });

  if (!record) {
    if (postData) {
      deps.log.event({ action: 'post.resolve', status: 'warn', dayKey: postData.dayKey, error: 'not canonical: no stored post record' });
      return result(false, null, 'NOT_CANONICAL');
    }
    return result(false, null, 'NO_CHALLENGE');
  }
  const cause = nonCanonicalCause(record, postData);
  if (cause) {
    deps.log.event({ action: 'post.resolve', status: 'warn', dayKey: record.dayKey, error: `not canonical: ${cause}` });
    return result(false, null, 'NOT_CANONICAL');
  }

  const loaded = await loadChallenge(deps, record.challengeId);
  if (!loaded.ok) return result(true, null, loaded.reason);
  if (!sameReference(record, loaded.record.manifest)) {
    deps.log.event({
      action: 'post.resolve',
      status: 'warn',
      dayKey: record.dayKey,
      contentHash: record.contentHash,
      error: 'frozen manifest does not match the post reference',
    });
    return result(true, null, 'MANIFEST_INVALID');
  }
  return result(true, loaded.record, loaded.record.voided ? 'VOIDED' : null);
};

// ------------------------------------------------------------ run liveness

/**
 * Whether a run still holds its user's single active slot:
 *  - ISSUED until its submit-by instant (inclusive: a first receipt at
 *    exactly submitBy is still timely);
 *  - VERIFYING until its verification deadline (inclusive);
 *  - never in a terminal state.
 * A run that is not live is stale and its pointer may be replaced.
 */
export const isRunLive = (run: RunRecord, now: number): boolean => {
  if (run.state === 'ISSUED') return now <= run.submitBy;
  if (run.state === 'VERIFYING') {
    return now <= verificationDeadline(run.firstReceivedAt ?? run.submitBy, dayWindow(run.dayKey).finalizesAt);
  }
  return false;
};

/** The caller-facing view of a stored run (GET /api/runs/:runId, bootstrap's activeRun). */
export const runStatusOf = (run: RunRecord): RunStatusResponse => ({
  runId: run.runId,
  challengeId: run.challengeId,
  dayKey: run.dayKey,
  state: run.state,
  startAt: isoOf(run.startAt),
  finishAt: isoOf(run.finishAt),
  submitBy: isoOf(run.submitBy),
  receipt: run.receipt,
  error: run.error,
});

export type ActiveRunLookup = {
  /** The pointer's run ID, live or stale. */
  pointer: string | null;
  /** The pointed-to run when it is the caller's and still live. */
  live: RunRecord | null;
};

/**
 * Reads the caller's active-run pointer and decides whether it is live. A
 * missing or corrupt run record, another user's run, or a run that is not
 * live makes the pointer stale.
 */
export const lookupActiveRun = async (deps: Deps, userId: string, now: number): Promise<ActiveRunLookup> => {
  const pointer = await readActiveRunId(deps, userId);
  if (!pointer) return { pointer: null, live: null };
  const run = await readRun(deps, pointer);
  return { pointer, live: run && run.userId === userId && isRunLive(run, now) ? run : null };
};

// ------------------------------------------------------------ start

type StartDecision =
  | { kind: 'active'; run: RunRecord }
  | { kind: 'issued'; run: RunRecord; replacedStale: string | null };

/**
 * POST /api/runs/start. Order: sign-in, rate limit (every request counts),
 * canonical post with an available challenge, competition OPEN, assigned
 * start before the close, then one atomic check-and-issue on the user's
 * active pointer.
 */
export const startRun = async (deps: Deps): Promise<RunStartResponse> => {
  const { userId } = requireUser(deps);
  const now = deps.clock.now();

  const limit = await consumeRateLimit(deps, 'start', userId, now);
  if (!limit.allowed) fail('RATE_LIMITED', 'Too many ranked starts. Try again shortly.', limit.retryAfterMs);

  const resolved = await resolvePostChallenge(deps);
  if (resolved.unavailable?.reason === 'VOIDED') fail('DAILY_CLOSED', resolved.unavailable.message);
  if (resolved.unavailable || !resolved.challenge || !resolved.post?.canonical) {
    return fail('CHALLENGE_UNAVAILABLE', resolved.unavailable?.message ?? UNAVAILABLE_MESSAGES.NO_CHALLENGE);
  }
  const { manifest } = resolved.challenge;
  const postId = resolved.post.postId;
  const day = dayWindow(manifest.dayKey);
  const state = competitionState(now, day, false);
  if (state === 'SCHEDULED') fail('DAILY_CLOSED', "This daily challenge hasn't opened yet.");
  if (state !== 'OPEN') fail('DAILY_CLOSED', 'This daily challenge has closed. Practice is still available.');
  const timing = runWindow(now);
  if (!canStartRanked(timing, day.closesAt)) {
    fail('DAILY_CLOSED', 'Too close to the daily close to start a ranked round. Practice is still available.');
  }

  const result = await withTransaction<StartDecision>(deps.redis, [Keys.active(userId)], async () => {
    const active = await lookupActiveRun(deps, userId, now);
    if (active.live) return abort({ kind: 'active', run: active.live });
    const runId = deps.ids.randomId();
    if (!RUN_ID_PATTERN.test(runId)) throw new Error('The ID port produced an invalid run ID');
    const run: RunRecord = {
      runId,
      userId,
      postId,
      dayKey: manifest.dayKey,
      challengeId: manifest.challengeId,
      contentHash: manifest.contentHash,
      rulesVersion: manifest.rulesVersion,
      issuedAt: now,
      startAt: timing.startAt,
      finishAt: timing.finishAt,
      submitBy: timing.submitBy,
      state: 'ISSUED',
      firstReceivedAt: null,
      inputHash: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      receipt: null,
      error: null,
    };
    // Overwriting the pointer is what clears a stale one, atomically.
    return commit({ kind: 'issued', run, replacedStale: active.pointer }, async (tx) => {
      await putRun(tx, run);
      await putActivePointer(tx, run);
    });
  });

  if (result.status === 'conflict') {
    deps.log.event({ action: 'run.start', status: 'error', dayKey: manifest.dayKey, error: 'transaction conflicts exhausted' });
    return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', BUSY_RETRY_MS);
  }
  const decision = result.value;
  if (decision.kind === 'active') {
    return fail('RUN_ACTIVE', 'You already have a ranked round in progress. Finish or abandon it first.');
  }
  const { run } = decision;
  if (decision.replacedStale) {
    deps.log.event({ action: 'run.active.stale_cleared', status: 'ok', runId: decision.replacedStale });
  }
  deps.log.event({ action: 'run.start', status: 'ok', dayKey: run.dayKey, contentHash: run.contentHash, runId: run.runId });
  return {
    runId: run.runId,
    challengeId: run.challengeId,
    contentHash: run.contentHash,
    rulesVersion: run.rulesVersion,
    serverNow: isoOf(now),
    startAt: isoOf(run.startAt),
    finishAt: isoOf(run.finishAt),
    submitBy: isoOf(run.submitBy),
    inputSamples: INPUT_SAMPLES,
  };
};

// ------------------------------------------------------------ abandon

/** Validates `{ runId }` exactly; anything else is INPUT_INVALID. */
export const parseAbandonRequest = (body: unknown): AbandonRequest => {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).join(',') !== 'runId' ||
    typeof (body as AbandonRequest).runId !== 'string' ||
    !RUN_ID_PATTERN.test((body as AbandonRequest).runId)
  ) {
    return fail('INPUT_INVALID', 'Expected exactly { "runId": "<run ID>" }');
  }
  return { runId: (body as AbandonRequest).runId };
};

type AbandonDecision =
  | { kind: 'abandoned'; run: RunRecord; clearedPointer: boolean }
  | { kind: 'already'; run: RunRecord }
  | { kind: 'refused'; code: 'RUN_NOT_FOUND' | 'RUN_OWNER_MISMATCH' | 'CONFLICT' };

const ABANDON_REFUSALS = {
  RUN_NOT_FOUND: 'No ranked round with that ID was found.',
  RUN_OWNER_MISMATCH: 'You can only abandon your own ranked round.',
  CONFLICT: 'This ranked round has already been submitted and can no longer be abandoned.',
} as const;

/**
 * POST /api/runs/abandon. Only the caller's own ISSUED run becomes
 * ABANDONED; repeating the call on an already abandoned run returns the
 * same answer (safe retry after a lost response). The active pointer is
 * cleared only if it still references this run. The run keeps its original
 * absolute expiry.
 */
export const abandonRun = async (deps: Deps, body: unknown): Promise<AbandonResponse> => {
  const { userId } = requireUser(deps);
  const { runId } = parseAbandonRequest(body);

  const result = await withTransaction<AbandonDecision>(
    deps.redis,
    [Keys.run(runId), Keys.active(userId)],
    async () => {
      const run = await readRun(deps, runId);
      if (!run) return abort({ kind: 'refused', code: 'RUN_NOT_FOUND' });
      if (run.userId !== userId) return abort({ kind: 'refused', code: 'RUN_OWNER_MISMATCH' });
      if (run.state === 'ABANDONED') return abort({ kind: 'already', run });
      if (run.state !== 'ISSUED') return abort({ kind: 'refused', code: 'CONFLICT' });
      const clearedPointer = (await readActiveRunId(deps, userId)) === runId;
      const abandoned: RunRecord = { ...run, state: 'ABANDONED' };
      return commit({ kind: 'abandoned', run: abandoned, clearedPointer }, async (tx) => {
        await putRun(tx, abandoned);
        if (clearedPointer) await tx.del(Keys.active(userId));
      });
    }
  );

  if (result.status === 'conflict') {
    deps.log.event({ action: 'run.abandon', status: 'error', runId, error: 'transaction conflicts exhausted' });
    return fail('STORAGE_UNAVAILABLE', 'The game service is busy. Try again.', BUSY_RETRY_MS);
  }
  const decision = result.value;
  if (decision.kind === 'refused') return fail(decision.code, ABANDON_REFUSALS[decision.code]);
  if (decision.kind === 'abandoned') {
    deps.log.event({ action: 'run.abandon', status: 'ok', runId, dayKey: decision.run.dayKey });
  }
  return { runId, state: 'ABANDONED' };
};
