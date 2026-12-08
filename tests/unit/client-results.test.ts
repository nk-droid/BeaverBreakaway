import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SHORTCUT_ROUTE, createAutopilot } from '../../src/client/game/autopilot.ts';
import { RoundDriver } from '../../src/client/game/driver.ts';
import { ApiRequestError } from '../../src/client/shell/api.ts';
import { submissionOutcome } from '../../src/client/shell/errors.ts';
import {
  decodeFrames,
  encodeFrames,
  recoverable,
  loadPending,
  pendingDeadline,
  pendingFrames,
  removePending,
  savePending,
  type RankedTranscript,
} from '../../src/client/shell/pending.ts';
import { resultNumbers, resultStatus } from '../../src/client/shell/results-model.ts';
import { traceRoute } from '../../src/client/shell/route.ts';
import type { GameSession, LocalRunResult, ResultsModel } from '../../src/client/shell/session.ts';
import { postUrlFor, practiceShare, verifiedShare } from '../../src/client/shell/share.ts';
import { ERROR_STATUS, idleFrames, type ErrorCode, type InputFrame, type VerifiedReceipt } from '../../src/shared/contracts/api.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { replayRun } from '../../src/shared/game/index.ts';

const manifest = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

/** A real transcript: the m0 autopilot round. */
const played = (() => {
  let driver: RoundDriver | null = null;
  driver = new RoundDriver({
    manifest,
    mode: 'ranked',
    startAtMs: 0,
    input: createAutopilot(SHORTCUT_ROUTE, () => (driver as RoundDriver).game),
  });
  for (let t = 0; t <= 60_000; t += 1000 / 30) driver.advance(t);
  driver.advance(60_000);
  return { frames: driver.frames.slice(), summary: driver.summary() };
})();

const session = (mode: 'ranked' | 'practice'): GameSession => ({ mode, manifest }) as unknown as GameSession;
const result = (mode: 'ranked' | 'practice', endedEarly = false): LocalRunResult => ({
  session: session(mode),
  frames: played.frames,
  summary: played.summary,
  endedEarly,
});

const receipt: VerifiedReceipt = {
  runId: 'run00000000000000000042',
  challengeId: manifest.challengeId,
  score: 21,
  bestHaul: 9,
  bridgesBuilt: 1,
  spentLogs: 3,
  finalStateHash: 'f'.repeat(64),
  inputHash: 'e'.repeat(64),
  acceptedAt: '2026-12-04T10:01:05.000Z',
  personalBest: 21,
  improved: true,
};

const apiError = (code: ErrorCode, retryable = false): ApiRequestError =>
  new ApiRequestError('api', `${code} message`, ERROR_STATUS[code], { code, message: `${code} message`, retryable });

describe('result states', () => {
  it('labels every screen honestly and only calls a receipt verified', () => {
    const cases: [ResultsModel, string, string, 'receipt' | 'local'][] = [
      [{ screen: 'ResultsLocal', result: result('practice') }, 'practice', 'Practice', 'local'],
      [{ screen: 'ResultsLocal', result: result('ranked') }, 'pending', 'Pending', 'local'],
      [{ screen: 'ResultsLocal', result: result('ranked', true) }, 'unranked', 'Local only', 'local'],
      [{ screen: 'Submitting', result: result('ranked'), attempt: 1 }, 'pending', 'Verifying', 'local'],
      [
        { screen: 'SubmissionRetry', result: result('ranked'), error: new ApiRequestError('network', 'x'), attempt: 1, autoRetryAtMs: 1 },
        'retry',
        'Not confirmed yet',
        'local',
      ],
      [{ screen: 'ResultsVerified', result: result('ranked'), receipt }, 'verified', 'Verified', 'receipt'],
      [{ screen: 'ResultsUnranked', result: result('ranked'), reason: 'expired', message: 'late' }, 'unranked', 'Expired (not ranked)', 'local'],
      [{ screen: 'ResultsUnranked', result: result('ranked'), reason: 'void', message: 'void' }, 'unranked', 'Day void (not ranked)', 'local'],
      [{ screen: 'ResultsUnranked', result: result('ranked'), reason: 'rejected', message: 'no' }, 'unranked', 'Not ranked', 'local'],
    ];
    for (const [model, tone, label, source] of cases) {
      const status = resultStatus(model);
      assert.equal(status.tone, tone, model.screen);
      assert.equal(status.label, label, model.screen);
      assert.equal(status.scoreSource, source, model.screen);
      if (model.screen !== 'ResultsVerified') {
        assert.notEqual(status.label, 'Verified', `${model.screen} never claims verified`);
        assert.doesNotMatch(status.scoreCaption, /\(verified\)$/, `${model.screen} never captions a verified score`);
      }
    }
  });

  it('shows the receipt numbers when verified and the local summary otherwise', () => {
    const verified = resultNumbers({ screen: 'ResultsVerified', result: result('ranked'), receipt: { ...receipt, score: 7 } });
    assert.equal(verified.score, 7, 'the server score wins over the local one');
    const local = resultNumbers({ screen: 'Submitting', result: result('ranked'), attempt: 1 });
    assert.equal(local.score, played.summary.score);
    assert.equal(local.receipt, null);
  });

  it('maps every submit outcome to retry or an honest unranked reason (D-027)', () => {
    const before = 1_000;
    const deadline = 10_000;
    const expect = (error: unknown, kind: string, reason?: string): void => {
      const outcome = submissionOutcome(error, before, deadline);
      assert.equal(outcome.kind, kind);
      if (reason) assert.equal(outcome.kind === 'unranked' && outcome.reason, reason);
    };
    expect(apiError('RUN_EXPIRED'), 'unranked', 'expired');
    expect(apiError('DAILY_CLOSED'), 'unranked', 'void');
    expect(apiError('CHALLENGE_UNAVAILABLE'), 'unranked', 'unavailable');
    for (const code of ['INPUT_INVALID', 'VERSION_MISMATCH', 'SUBMISSION_CONFLICT', 'CONFLICT', 'RUN_NOT_FOUND', 'RUN_OWNER_MISMATCH'] as ErrorCode[]) {
      expect(apiError(code), 'unranked', 'rejected');
    }
    for (const code of ['VERIFICATION_BUSY', 'RATE_LIMITED', 'STORAGE_UNAVAILABLE', 'RUN_TOO_EARLY'] as ErrorCode[]) {
      expect(apiError(code, true), 'retry');
    }
    expect(new ApiRequestError('network', 'lost'), 'retry');
    expect(new ApiRequestError('timeout', 'slow'), 'retry');
    const late = submissionOutcome(apiError('STORAGE_UNAVAILABLE', true), deadline + 1, deadline);
    assert.equal(late.kind === 'unranked' && late.reason, 'expired', 'a persistence failure past the deadline stays local, never verified (R12)');
  });
});

describe('pending ranked transcripts', () => {
  const data = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  beforeEach(() => {
    data.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
      },
    });
  });
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  const transcript = (runId: string, frames: readonly InputFrame[] = played.frames): RankedTranscript => ({
    runId,
    challengeId: manifest.challengeId,
    dayKey: manifest.dayKey,
    contentHash: manifest.contentHash,
    rulesVersion: manifest.rulesVersion,
    finishAt: '2026-12-04T10:01:03.000Z',
    submitBy: '2026-12-04T10:01:18.000Z',
    frames,
    summary: played.summary,
  });

  it('encodes transcripts compactly and losslessly', () => {
    const encoded = encodeFrames(played.frames);
    assert.equal(encoded.length, 1200);
    assert.deepEqual(decodeFrames(encoded), played.frames);
    assert.equal(decodeFrames('zz'.repeat(600)), null, 'directions above 256 are rejected');
    assert.equal(decodeFrames(encoded.slice(2)), null);
  });

  it('survives a reload keyed by run ID and replays to the same result', () => {
    assert.equal(savePending(transcript('run00000000000000000001'), 1), true);
    assert.equal(savePending(transcript('run00000000000000000002'), 2), true);
    const raw = data.get('bb:pending');
    assert.ok(raw && raw.length < 4000, 'small enough for device storage');
    const stored = loadPending();
    assert.deepEqual(stored.map((r) => r.runId), ['run00000000000000000002', 'run00000000000000000001']);
    const frames = pendingFrames(stored[0]!);
    const replay = replayRun(manifest, frames);
    assert.ok(replay.ok);
    assert.equal(replay.summary.finalStateHash, played.summary.finalStateHash);
    assert.equal(pendingDeadline(stored[0]!), Date.parse('2026-12-04T10:01:18.000Z') + 30_000);
    removePending('run00000000000000000002');
    assert.deepEqual(loadPending().map((r) => r.runId), ['run00000000000000000001']);
  });

  it('resends saved runs while the server can still answer and drops older ones', () => {
    savePending(transcript('run00000000000000000005'), 1);
    const [run] = loadPending();
    assert.ok(run);
    const finished = Date.parse(run.finishAt);
    assert.deepEqual(recoverable([run], finished + 60_000).send.map((r) => r.runId), [run.runId], 'past the deadline it still asks the server');
    assert.deepEqual(recoverable([run], finished + 25 * 3_600_000).drop.map((r) => r.runId), [run.runId]);
  });

  it('refuses incomplete transcripts and ignores corrupt storage', () => {
    assert.equal(savePending(transcript('run00000000000000000003', idleFrames().slice(0, 500)), 1), false);
    data.set('bb:pending', JSON.stringify({ x: { v: 1, runId: 'bad' }, y: 'junk' }));
    assert.deepEqual(loadPending(), []);
    data.set('bb:pending', '{not json');
    assert.deepEqual(loadPending(), []);
  });

  it('never holds a practice result, so it cannot be promoted after sign-in (R14)', () => {
    // Only a server-issued ranked run has a run ID; the store has no other entry point.
    assert.equal(savePending({ ...transcript('practice'), runId: 'practice' }, 1), false);
    assert.deepEqual(loadPending(), []);
  });
});

describe('sharing', () => {
  const context = { title: 'The Shortcut', dailyNumber: 3, postUrl: postUrlFor('t3_abc123') };

  it('builds the ranked text only from the receipt and server rank', () => {
    const payload = verifiedShare(receipt, { rank: 2, participants: 14 }, context);
    assert.match(payload.text, /Daily #3: The Shortcut/);
    assert.match(payload.text, /I banked 21 logs \(verified\) and built 1 bridge\. New personal best! I'm ranked 2 of 14\./);
    assert.match(payload.text, /https:\/\/www\.reddit\.com\/comments\/abc123\//);
    assert.doesNotMatch(payload.text, /%|percent|top /i, 'never a percentile');
  });

  it('ignores anything in the page URL (R15)', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?score=999&rank=1', href: 'x?score=999' } });
    try {
      const payload = verifiedShare(receipt, { rank: 5, participants: 9 }, context);
      assert.doesNotMatch(payload.text, /999/);
      assert.match(payload.text, /21 logs/);
    } finally {
      if (original) Object.defineProperty(globalThis, 'location', original);
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('labels practice as practice and validates post links', () => {
    const payload = practiceShare(played.summary, context);
    assert.match(payload.text, /\(practice\)/);
    assert.match(payload.text, /isn't ranked/);
    assert.equal(postUrlFor('javascript:alert(1)'), null);
    assert.equal(postUrlFor(null), null);
  });
});

describe('route thumbnail', () => {
  it('rebuilds the beaver path, deposits and bridges from the transcript', () => {
    const trace = traceRoute(manifest, played.frames);
    assert.equal(trace.points.length, 600);
    assert.equal(trace.deposits.reduce((n, d) => n + d.count, 0), played.summary.score);
    assert.deepEqual([...trace.openBridges], ['bridge-mid']);
    const partial = traceRoute(manifest, played.frames.slice(0, 50));
    assert.equal(partial.points.length, 50, 'an ended practice round traces what was played');
  });
});
