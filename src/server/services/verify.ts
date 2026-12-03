import {
  RUN_ID_PATTERN,
  hashInputFrames,
  parseRunSubmission,
  type ApiError,
  type InputFrame,
  type RunStatusResponse,
  type VerifiedReceipt,
} from '../../shared/contracts/api.ts';
import type { RunSummary } from '../../shared/contracts/engine.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { RULES } from '../../shared/contracts/rules.ts';
import { Keys, type RunRecord } from '../../shared/contracts/storage.ts';
import {
  VERIFY_LEASE_MS,
  dayWindow,
  receiptTiming,
  verificationDeadline,
} from '../../shared/contracts/time.ts';
import { checkInvariants, createGame, replayRun } from '../../shared/game/index.ts';
import { fail, requireUser } from '../routes/http.ts';
import {
  abort,
  commit,
  consumeRateLimit,
  encodeFrames,
  isExclusionActive,
  loadChallenge,
  putRun,
  readActiveRunId,
  readExclusion,
  readRun,
  storeReplaySample,
  withTransaction,
  type ChallengeLoad,
} from '../storage/index.ts';
import { RUN_ERRORS, acceptVerifiedRun, runError } from './ranking.ts';
import { BUSY_RETRY_MS, runStatusOf } from './session.ts';

/**
 * Replay verification and submission (A31, BACKEND "Replay verification and
 * submission recovery"). The server never accepts a score: it replays the
 * 600 submitted samples with the shared engine on the run's stored frozen
 * manifest and records only what the engine derives.
 *
 * Run states: ISSUED -> VERIFYING (claimed with a lease) -> ACCEPTED or
 * REJECTED; ISSUED -> EXPIRED (first receipt after submitBy); ISSUED ->
 * ABANDONED (A30). Every transition is an optimistic transaction on the run
 * key, so duplicate and concurrent requests settle exactly once.
 */

const RUN_NOT_FOUND = 'No ranked round with that ID was found.';

// ------------------------------------------------------------ replay

export type Verification = { ok: true; summary: RunSummary } | { ok: false; error: ApiError };

/**
 * Replays a transcript on the run's own manifest and checks the engine's
 * invariants plus conservative bounds. Pure: no storage, no clock.
 */
export const verifyTranscript = (
  manifest: DailyManifest,
  run: Pick<RunRecord, 'contentHash' | 'rulesVersion'>,
  frames: readonly InputFrame[]
): Verification => {
  if (manifest.contentHash !== run.contentHash || manifest.rulesVersion !== run.rulesVersion) {
    return { ok: false, error: runError('VERSION_MISMATCH', 'The stored challenge no longer matches this round.') };
  }
  const result = replayRun(manifest, frames);
  if (!result.ok) {
    return { ok: false, error: runError(result.reason, `This round could not be verified: ${result.message}`) };
  }
  const { summary, state } = result;
  const rules = RULES[manifest.rulesVersion];

  // The final game: a fresh context with the opened bridges' cells walkable
  // (D-006), so the invariant checker sees the terrain the run ended on.
  const game = createGame(manifest);
  for (const bridge of manifest.bridges) {
    if (state.bridges[bridge.id] === 'OPEN') for (const cell of bridge.cells) game.context.blocked[cell] = 0;
  }
  game.state = state;
  const problems = checkInvariants(game);

  const logs = manifest.logs.length;
  const bounded =
    summary.ticks === rules.durationTicks &&
    state.finished &&
    summary.contentHash === run.contentHash &&
    summary.rulesVersion === run.rulesVersion &&
    Number.isSafeInteger(summary.score) &&
    summary.score >= 0 &&
    summary.score <= logs &&
    summary.score + summary.spentLogs <= logs &&
    summary.bestHaul <= rules.carryLimit &&
    summary.bestHaul <= summary.score &&
    summary.bridgesBuilt <= manifest.bridges.length;
  if (problems.length > 0 || !bounded) return { ok: false, error: RUN_ERRORS.unverifiable() };
  return { ok: true, summary };
};

// ------------------------------------------------------------ run status

/**
 * A stored run as it stands at `now`. Nothing rewrites a run that simply
 * ran out of time, so its terminal state is derived: an ISSUED run past
 * submitBy is EXPIRED, and a VERIFYING run past its verification deadline
 * is REJECTED. Never an indefinite VERIFYING.
 */
export const effectiveRun = (run: RunRecord, now: number): RunRecord => {
  if (run.state === 'ISSUED' && now > run.submitBy) return { ...run, state: 'EXPIRED', error: RUN_ERRORS.expired() };
  if (
    run.state === 'VERIFYING' &&
    now > verificationDeadline(run.firstReceivedAt ?? run.submitBy, dayWindow(run.dayKey).finalizesAt)
  ) {
    return { ...run, state: 'REJECTED', leaseOwner: null, leaseExpiresAt: null, error: RUN_ERRORS.processingTimeout() };
  }
  return run;
};

/** GET /api/runs/:runId. A missing or foreign run is the same RUN_NOT_FOUND, revealing nothing (R03). */
export const runStatusForCaller = async (deps: Deps, runId: string): Promise<RunStatusResponse> => {
  const { userId } = requireUser(deps);
  const run = RUN_ID_PATTERN.test(runId) ? await readRun(deps, runId) : null;
  if (!run || run.userId !== userId) return fail('RUN_NOT_FOUND', RUN_NOT_FOUND);
  return runStatusOf(effectiveRun(run, deps.clock.now()));
};

// ------------------------------------------------------------ submission

type Settled = { kind: 'receipt'; receipt: VerifiedReceipt } | { kind: 'error'; error: ApiError };

/**
 * The answer for a run that is already terminal, so retries are idempotent
 * (R09) and a different transcript for the same run conflicts (R10).
 * Null when the run can still be claimed.
 */
const settledOutcome = (run: RunRecord, inputHash: string): Settled | null => {
  const conflict = (): Settled => ({
    kind: 'error',
    error: runError('SUBMISSION_CONFLICT', 'A different transcript was already submitted for this round.'),
  });
  switch (run.state) {
    case 'ACCEPTED':
      return run.inputHash === inputHash && run.receipt ? { kind: 'receipt', receipt: run.receipt } : conflict();
    case 'REJECTED':
      if (run.inputHash !== null && run.inputHash !== inputHash) return conflict();
      return { kind: 'error', error: run.error ?? RUN_ERRORS.unverifiable() };
    case 'EXPIRED':
      return { kind: 'error', error: run.error ?? RUN_ERRORS.expired() };
    case 'ABANDONED':
      return { kind: 'error', error: RUN_ERRORS.abandoned() };
    case 'VERIFYING':
      return run.inputHash !== inputHash ? conflict() : null;
    case 'ISSUED':
      return null;
  }
};

const settle = (outcome: Settled): VerifiedReceipt =>
  outcome.kind === 'receipt'
    ? outcome.receipt
    : fail(outcome.error.code, outcome.error.message, outcome.error.retryAfterMs);

type Claim = Settled | { kind: 'verify'; run: RunRecord };

/**
 * Moves the run toward verification in one transaction on the run key (and
 * the active pointer, which a terminal transition clears if it still points
 * here):
 *  - ISSUED: classify the first receipt (finishAt and submitBy inclusive).
 *    Too early: RUN_TOO_EARLY, nothing changes (R07). Late: EXPIRED (kept
 *    as a local result). Timely: VERIFYING with firstReceivedAt, inputHash
 *    and a VERIFY_LEASE_MS lease.
 *  - VERIFYING with the same hash: a live lease means VERIFICATION_BUSY; an
 *    expired or released lease may be reclaimed until the verification
 *    deadline (R11); past it the run is REJECTED.
 *  - An active exclusion or a voided day settles the run REJECTED.
 */
const claimVerification = (
  deps: Deps,
  runId: string,
  userId: string,
  inputHash: string,
  now: number,
  challenge: ChallengeLoad
) =>
  withTransaction<Claim>(deps.redis, [Keys.run(runId), Keys.active(userId)], async () => {
    const run = await readRun(deps, runId);
    if (!run || run.userId !== userId) return abort({ kind: 'error', error: runError('RUN_NOT_FOUND', RUN_NOT_FOUND) });
    const settled = settledOutcome(run, inputHash);
    if (settled) return abort(settled);

    const activeId = await readActiveRunId(deps, userId);
    const finish = (state: 'REJECTED' | 'EXPIRED', error: ApiError) =>
      commit<Claim>({ kind: 'error', error }, async (tx) => {
        await putRun(tx, {
          ...run,
          state,
          firstReceivedAt: run.firstReceivedAt ?? now,
          inputHash: run.inputHash ?? inputHash,
          leaseOwner: null,
          leaseExpiresAt: null,
          error,
        });
        if (activeId === runId) await tx.del(Keys.active(userId));
      });

    if (run.state === 'VERIFYING') {
      const deadline = verificationDeadline(run.firstReceivedAt ?? run.submitBy, dayWindow(run.dayKey).finalizesAt);
      if (now > deadline) return finish('REJECTED', RUN_ERRORS.processingTimeout());
      if (run.leaseExpiresAt !== null && run.leaseExpiresAt > now) {
        return abort<Claim>({
          kind: 'error',
          error: runError('VERIFICATION_BUSY', 'This round is being verified. Check again shortly.', run.leaseExpiresAt - now),
        });
      }
    } else {
      const timing = receiptTiming(run, now);
      if (timing === 'TOO_EARLY') {
        return abort<Claim>({
          kind: 'error',
          error: runError('RUN_TOO_EARLY', 'This round has not finished yet.', run.finishAt - now),
        });
      }
      if (timing === 'EXPIRED') return finish('EXPIRED', RUN_ERRORS.expired());
    }

    if (isExclusionActive(await readExclusion(deps, run.dayKey, userId))) return finish('REJECTED', RUN_ERRORS.excluded());
    if (!challenge.ok) {
      return abort<Claim>({ kind: 'error', error: runError('CHALLENGE_UNAVAILABLE', "This round's challenge can't be loaded right now.") });
    }
    if (challenge.record.voided) return finish('REJECTED', RUN_ERRORS.voided());

    const claimed: RunRecord = {
      ...run,
      state: 'VERIFYING',
      firstReceivedAt: run.firstReceivedAt ?? now,
      inputHash,
      leaseOwner: deps.ids.randomId(),
      leaseExpiresAt: now + VERIFY_LEASE_MS,
    };
    return commit<Claim>({ kind: 'verify', run: claimed }, (tx) => putRun(tx, claimed));
  });

/** Settles our claim REJECTED after a failed replay, if it is still ours to settle. Best effort. */
const rejectClaim = async (deps: Deps, claimed: RunRecord, error: ApiError): Promise<void> => {
  try {
    await withTransaction(deps.redis, [Keys.run(claimed.runId), Keys.active(claimed.userId)], async () => {
      const run = await readRun(deps, claimed.runId);
      if (!run || run.state !== 'VERIFYING' || run.inputHash !== claimed.inputHash) return abort(null);
      const activeId = await readActiveRunId(deps, claimed.userId);
      return commit(null, async (tx) => {
        await putRun(tx, { ...run, state: 'REJECTED', leaseOwner: null, leaseExpiresAt: null, error });
        if (activeId === claimed.runId) await tx.del(Keys.active(claimed.userId));
      });
    });
  } catch {
    deps.log.event({ action: 'run.submit', status: 'error', runId: claimed.runId, error: 'could not store rejection' });
  }
};

/** Releases our lease so a retry can reclaim at once instead of waiting it out. Best effort. */
const releaseLease = async (deps: Deps, claimed: RunRecord): Promise<void> => {
  try {
    await withTransaction(deps.redis, [Keys.run(claimed.runId)], async () => {
      const run = await readRun(deps, claimed.runId);
      if (!run || run.state !== 'VERIFYING' || run.leaseOwner !== claimed.leaseOwner) return abort(null);
      return commit(null, (tx) => putRun(tx, { ...run, leaseOwner: null, leaseExpiresAt: null }));
    });
  } catch {
    // The lease simply expires after VERIFY_LEASE_MS.
  }
};

const busy = (): never =>
  fail('VERIFICATION_BUSY', 'The game service is busy verifying rounds. Try again shortly.', BUSY_RETRY_MS);

/**
 * POST /api/runs/submit. `raw` is the bounded request body, validated by
 * parseRunSubmission before anything else. Order: sign-in, payload, the
 * caller's own run, matching challenge version, idempotent answer for a
 * settled run, submit rate limit, claim, replay, atomic acceptance. A
 * storage failure is never reported as success (R12).
 */
export const submitRun = async (deps: Deps, raw: string): Promise<VerifiedReceipt> => {
  const { userId } = requireUser(deps);
  const parsed = parseRunSubmission(raw);
  if (!parsed.ok) return fail('INPUT_INVALID', parsed.message);
  const submission = parsed.value;
  const receivedAt = deps.clock.now();

  const run = await readRun(deps, submission.runId);
  if (!run) return fail('RUN_NOT_FOUND', RUN_NOT_FOUND);
  if (run.userId !== userId) return fail('RUN_OWNER_MISMATCH', 'This ranked round belongs to another player.');
  if (submission.contentHash !== run.contentHash || submission.rulesVersion !== run.rulesVersion) {
    return fail('VERSION_MISMATCH', 'This submission is for a different version of the challenge than its round.');
  }
  const inputHash = hashInputFrames(submission.frames);
  // A lost-response retry of a settled run gets its stored answer without
  // spending the submit rate limit.
  const settled = settledOutcome(run, inputHash);
  if (settled) return settle(settled);

  const limit = await consumeRateLimit(deps, 'submit', userId, receivedAt);
  if (!limit.allowed) return fail('RATE_LIMITED', 'Too many submissions. Try again shortly.', limit.retryAfterMs);

  const challenge = await loadChallenge(deps, run.challengeId);
  const claim = await claimVerification(deps, run.runId, userId, inputHash, receivedAt, challenge);
  if (claim.status === 'conflict') return busy();
  if (claim.value.kind !== 'verify') {
    if (claim.value.kind === 'error') {
      deps.log.event({ action: 'run.submit', status: 'warn', runId: run.runId, dayKey: run.dayKey, error: claim.value.error.code });
    }
    return settle(claim.value);
  }
  const claimed = claim.value.run;
  if (!challenge.ok) return busy(); // Unreachable: the claim requires a loaded challenge.

  const verdict = verifyTranscript(challenge.record.manifest, claimed, submission.frames);
  if (!verdict.ok) {
    await rejectClaim(deps, claimed, verdict.error);
    deps.log.event({ action: 'run.submit', status: 'warn', runId: run.runId, dayKey: run.dayKey, error: verdict.error.code });
    return fail(verdict.error.code, verdict.error.message);
  }

  let accepted;
  try {
    accepted = await acceptVerifiedRun(deps, claimed, verdict.summary);
  } catch (error) {
    await releaseLease(deps, claimed);
    deps.log.event({ action: 'run.submit', status: 'error', runId: run.runId, dayKey: run.dayKey, error: 'storage failure' });
    throw error;
  }
  if (accepted.status === 'conflict') {
    await releaseLease(deps, claimed);
    return busy();
  }
  const outcome = accepted.value;
  if (outcome.kind === 'settled') {
    const answer = outcome.run ? settledOutcome(effectiveRun(outcome.run, deps.clock.now()), inputHash) : null;
    return answer ? settle(answer) : busy();
  }
  if (outcome.kind === 'rejected') {
    deps.log.event({ action: 'run.submit', status: 'warn', runId: run.runId, dayKey: run.dayKey, error: outcome.error.code });
    return fail(outcome.error.code, outcome.error.message);
  }

  const { receipt } = outcome;
  if (receipt.improved) {
    try {
      await storeReplaySample(deps, run.dayKey, userId, {
        runId: run.runId,
        score: receipt.score,
        inputHash,
        frames: encodeFrames(submission.frames),
      });
    } catch {
      deps.log.event({ action: 'replay.sample', status: 'warn', runId: run.runId, error: 'not stored' });
    }
  }
  deps.log.event({
    action: 'run.submit',
    status: 'ok',
    runId: run.runId,
    dayKey: run.dayKey,
    contentHash: run.contentHash,
    durationMs: deps.clock.now() - receivedAt,
  });
  return receipt;
};
