import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunRecord } from '../../src/shared/contracts/storage.ts';
import { PROCESSING_DEADLINE_MS, dayWindow, isoOf, runWindow } from '../../src/shared/contracts/time.ts';
import { isRunLive, parseAbandonRequest, runStatusOf } from '../../src/server/services/session.ts';
import { ApiFailure } from '../../src/server/routes/http.ts';

const DAY = '2026-12-10';
const { closesAt, finalizesAt } = dayWindow(DAY);

const runAt = (issuedAt: number, overrides: Partial<RunRecord> = {}): RunRecord => ({
  runId: 'run00000000000000000001',
  userId: 't2_alice',
  postId: 't3_post',
  dayKey: DAY,
  challengeId: `bb-${DAY}`,
  contentHash: 'a'.repeat(64),
  rulesVersion: 'bb-rules-1',
  issuedAt,
  ...runWindow(issuedAt),
  state: 'ISSUED',
  firstReceivedAt: null,
  inputHash: null,
  leaseOwner: null,
  leaseExpiresAt: null,
  receipt: null,
  error: null,
  ...overrides,
});

describe('run liveness (one active run per user)', () => {
  it('keeps an ISSUED run live through its submit-by instant inclusive', () => {
    const run = runAt(closesAt - 10 * 60_000);
    assert.equal(isRunLive(run, run.issuedAt), true);
    assert.equal(isRunLive(run, run.submitBy), true);
    assert.equal(isRunLive(run, run.submitBy + 1), false);
  });

  it('keeps a VERIFYING run live until first receipt + 30 s inclusive', () => {
    const run = runAt(closesAt - 10 * 60_000);
    const verifying = { ...run, state: 'VERIFYING' as const, firstReceivedAt: run.finishAt + 500 };
    assert.equal(isRunLive(verifying, run.finishAt + 500 + PROCESSING_DEADLINE_MS), true);
    assert.equal(isRunLive(verifying, run.finishAt + 501 + PROCESSING_DEADLINE_MS), false);
  });

  it('ends the latest possible run before finalization', () => {
    // Issued as late as possible: start 1 ms before the close.
    const run = runAt(closesAt - 3_001);
    const verifying = { ...run, state: 'VERIFYING' as const, firstReceivedAt: run.submitBy };
    assert.equal(run.submitBy + PROCESSING_DEADLINE_MS, closesAt + 104_999);
    assert.ok(run.submitBy + PROCESSING_DEADLINE_MS < finalizesAt);
    assert.equal(isRunLive(verifying, run.submitBy + PROCESSING_DEADLINE_MS), true);
    assert.equal(isRunLive(verifying, run.submitBy + PROCESSING_DEADLINE_MS + 1), false);
  });

  it("defensively caps a VERIFYING run's liveness at the day's finalization", () => {
    // Not reachable through the API; guards a record with an out-of-window receipt time.
    const run = runAt(closesAt - 3_001);
    const verifying = { ...run, state: 'VERIFYING' as const, firstReceivedAt: finalizesAt - 10_000 };
    assert.equal(isRunLive(verifying, finalizesAt), true);
    assert.equal(isRunLive(verifying, finalizesAt + 1), false);
  });

  it('never treats a terminal run as live', () => {
    const run = runAt(closesAt - 10 * 60_000);
    for (const state of ['ACCEPTED', 'REJECTED', 'ABANDONED', 'EXPIRED'] as const) {
      assert.equal(isRunLive({ ...run, state }, run.issuedAt), false, state);
    }
  });

  it('presents a stored run with ISO instants', () => {
    const run = runAt(closesAt - 10 * 60_000);
    assert.deepEqual(runStatusOf(run), {
      runId: run.runId,
      challengeId: run.challengeId,
      dayKey: run.dayKey,
      state: 'ISSUED',
      startAt: isoOf(run.startAt),
      finishAt: isoOf(run.finishAt),
      submitBy: isoOf(run.submitBy),
      receipt: null,
      error: null,
    });
  });
});

describe('abandon request validation', () => {
  it('accepts exactly { runId } with a valid run ID', () => {
    assert.deepEqual(parseAbandonRequest({ runId: 'run00000000000000000001' }), { runId: 'run00000000000000000001' });
  });

  it('rejects everything else as INPUT_INVALID', () => {
    for (const body of [null, [], 'run00000000000000000001', {}, { runId: 'x' }, { runId: 'run00000000000000000001', extra: 1 }]) {
      assert.throws(
        () => parseAbandonRequest(body),
        (error: unknown) => error instanceof ApiFailure && error.error.code === 'INPUT_INVALID'
      );
    }
  });
});
