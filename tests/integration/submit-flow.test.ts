import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  hashInputFrames,
  idleFrames,
  type ApiError,
  type RunStatusResponse,
  type VerifiedReceipt,
} from '../../src/shared/contracts/api.ts';
import { Keys, RATE_LIMITS, REPLAY_SAMPLES_PER_DAY } from '../../src/shared/contracts/storage.ts';
import { PROCESSING_DEADLINE_MS, VERIFY_LEASE_MS, parseIso } from '../../src/shared/contracts/time.ts';
import { withContentHash } from '../../src/shared/contracts/manifest.ts';
import { replayRun } from '../../src/shared/game/index.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import {
  TODAY,
  call,
  framesOf,
  playRun,
  startRun,
  storedRun,
  submissionBody,
  submit,
  visit,
  world,
} from './ranking-support.ts';

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

describe('POST /api/runs/submit: verified receipts', () => {
  it('replays the transcript and returns the engine-derived receipt', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { run, reply } = await playRun(w, 'bridge');
    assert.equal(reply.status, 200);
    const engine = replayRun(w.today.manifest, framesOf('bridge'));
    assert.ok(engine.ok);
    assert.deepEqual(reply.body, {
      runId: run.runId,
      challengeId: w.today.manifest.challengeId,
      score: engine.summary.score,
      bestHaul: engine.summary.bestHaul,
      bridgesBuilt: engine.summary.bridgesBuilt,
      spentLogs: engine.summary.spentLogs,
      finalStateHash: engine.summary.finalStateHash,
      inputHash: hashInputFrames(framesOf('bridge')),
      acceptedAt: run.finishAt,
      personalBest: 15,
      improved: true,
    } satisfies VerifiedReceipt);
    const stored = await storedRun(w.p, run.runId);
    assert.deepEqual([stored.state, stored.firstReceivedAt, stored.leaseOwner], ['ACCEPTED', ms(run.finishAt), null]);
    assert.deepEqual(stored.receipt, reply.body);
    assert.equal(await w.p.redis.get(Keys.active('t2_alice')), undefined, 'the active pointer is cleared');
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 15);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    assert.ok(w.p.log.entries.some((e) => e.action === 'run.submit' && e.status === 'ok' && e.runId === run.runId));
    assert.ok(!JSON.stringify(w.p.log.entries).includes('t2_alice'));
  });

  it('records a valid zero-score run as participation (L05)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { reply } = await playRun(w, 'idle');
    assert.equal(reply.status, 200);
    assert.deepEqual([reply.body.score, reply.body.personalBest, reply.body.improved], [0, 0, true]);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 0);
    const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_alice'))) ?? '{}') as { days: string[] };
    assert.deepEqual(profile.days, [TODAY]);
  });

  it('returns the same stored receipt for a byte-identical retry without a second completion (R09)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { run, body, reply } = await playRun(w, 'capacity');
    const snapshot = async () => ({
      run: await w.p.redis.get(Keys.run(run.runId)),
      profile: await w.p.redis.get(Keys.profile('t2_alice')),
      buckets: await w.p.redis.hGetAll(Keys.buckets(TODAY)),
      lb: await w.p.redis.zRange(Keys.leaderboard(TODAY), 0, -1),
    });
    const before = await snapshot();
    w.p.clock.advance(5_000);
    const again = await submit(w.app, body);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, reply.body, 'the original receipt, including its acceptedAt');
    assert.deepEqual(await snapshot(), before);
    // The retry of a settled run does not spend the submit rate limit.
    for (let i = 0; i < RATE_LIMITS.submit.max + 2; i += 1) assert.equal((await submit(w.app, body)).status, 200);
  });

  it('rejects a different transcript for an accepted run as a submission conflict (R10)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { run } = await playRun(w, 'capacity');
    const other = await submit(w.app, submissionBody(run, framesOf('bridge')));
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'SUBMISSION_CONFLICT');
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 12);
  });

  it('stores a bounded diagnostic sample of the best transcript only', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { run } = await playRun(w, 'capacity');
    const sample = JSON.parse((await w.p.redis.get(Keys.replay(TODAY, 't2_alice'))) ?? '{}') as { runId: string; score: number };
    assert.deepEqual([sample.runId, sample.score], [run.runId, 12]);
    assert.equal(await w.p.redis.get(Keys.replayCount(TODAY)), '1');
    w.p.clock.advance(20_000);
    await playRun(w, 'banking');
    assert.equal(
      (JSON.parse((await w.p.redis.get(Keys.replay(TODAY, 't2_alice'))) ?? '{}') as { score: number }).score,
      12,
      'a lower score does not replace the sample'
    );
    assert.ok(REPLAY_SAMPLES_PER_DAY >= 1);
  });
});

describe('POST /api/runs/submit: identity and ownership', () => {
  it('requires sign-in before reading the body', async () => {
    const w = await world();
    visit(w.p, w.today);
    const res = await submit(w.app, 'garbage');
    assert.deepEqual([res.status, res.body.code], [401, 'AUTH_REQUIRED']);
  });

  it("refuses another player's run without revealing its receipt (R03)", async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const { run, body } = await playRun(w, 'bridge');
    visit(w.p, w.today, 't2_mallory');
    const res = await submit(w.app, body);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, {
      code: 'RUN_OWNER_MISMATCH',
      message: 'This ranked round belongs to another player.',
      retryable: false,
    });
    const status = await call<ApiError>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.deepEqual([status.status, status.body.code], [404, 'RUN_NOT_FOUND']);
    assert.ok(!JSON.stringify([res.body, status.body]).includes('15'));
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_mallory'), undefined);
  });

  it('reports an unknown run as not found', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    const res = await submit(w.app, submissionBody({ ...run, runId: 'run99999999999999999999' }, idleFrames()));
    assert.deepEqual([res.status, res.body.code], [404, 'RUN_NOT_FOUND']);
  });
});

describe('POST /api/runs/submit: forged and malformed payloads (R05, R06, R15)', () => {
  it('rejects forged scores, durations, hashes and rules before any replay', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt));
    const frames = framesOf('capacity');
    const cases: [string, string, number, string][] = [
      ['claimed score', JSON.stringify({ ...JSON.parse(submissionBody(run, frames)), score: 96 }), 400, 'INPUT_INVALID'],
      ['claimed receipt', JSON.stringify({ ...JSON.parse(submissionBody(run, frames)), receipt: { score: 96 } }), 400, 'INPUT_INVALID'],
      ['short duration', submissionBody(run, frames.slice(0, 300)), 400, 'INPUT_INVALID'],
      ['long duration', submissionBody(run, [...frames, { sample: 600, direction: 256, build: false }]), 400, 'INPUT_INVALID'],
      ['unknown rules', submissionBody(run, frames, { rulesVersion: 'bb-rules-9' as never }), 400, 'INPUT_INVALID'],
      ['other content', submissionBody(run, frames, { contentHash: 'e'.repeat(64) }), 409, 'VERSION_MISMATCH'],
      ['duplicate sample', submissionBody(run, frames.map((f, i) => (i === 7 ? { ...f, sample: 6 } : f))), 400, 'INPUT_INVALID'],
      ['invalid direction', submissionBody(run, frames.map((f, i) => (i === 9 ? { ...f, direction: 257 } : f))), 400, 'INPUT_INVALID'],
      ['string build flag', submissionBody(run, frames.map((f, i) => (i === 3 ? { ...f, build: 'yes' as never } : f))), 400, 'INPUT_INVALID'],
      ['excessive bytes', `${submissionBody(run, frames).slice(0, -1)},"pad":"${'x'.repeat(50_000)}"}`, 400, 'INPUT_INVALID'],
      ['not JSON', '{"runId":', 400, 'INPUT_INVALID'],
    ];
    for (const [name, body, status, code] of cases) {
      const res = await submit(w.app, body);
      assert.deepEqual([res.status, res.body.code], [status, code], name);
    }
    const stored = await storedRun(w.p, run.runId);
    assert.deepEqual([stored.state, stored.inputHash], ['ISSUED', null], 'nothing was claimed or replayed');
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    // The genuine transcript still verifies afterwards.
    const genuine = await submit(w.app, submissionBody(run, frames));
    assert.deepEqual([genuine.status, genuine.body.score], [200, 12]);
  });

  it('ignores a forged score in share links and query strings (R15)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    await playRun(w, 'banking');
    const board = await call<{ rows: { score: number }[] }>(w.app, 'GET', '/api/leaderboard?score=96&userId=t2_alice&page=1');
    assert.deepEqual(board.body.rows.map((r) => r.score), [9]);
    const share = await call<ApiError>(w.app, 'POST', '/api/runs/submit?score=96', '{"score":96}');
    assert.equal(share.body.code, 'INPUT_INVALID');
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 9);
  });
});

describe('POST /api/runs/submit: verification failures', () => {
  it('rejects a run whose frozen challenge changed under it, and remembers the rejection', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    // The challenge record is rewritten with different (valid) content under the same ID.
    const record = JSON.parse((await w.p.redis.get(Keys.challenge(w.today.manifest.challengeId))) ?? '{}') as {
      manifest: { title: string };
    };
    const { contentHash: _old, ...body } = { ...w.today.manifest, title: 'Rewritten after freeze' };
    const rewritten = withContentHash(body);
    await w.p.redis.set(Keys.challenge(rewritten.challengeId), JSON.stringify({ ...record, manifest: rewritten }));
    w.p.clock.set(ms(run.finishAt));
    const submission = submissionBody(run, framesOf('bridge'));
    const res = await submit(w.app, submission);
    assert.deepEqual([res.status, res.body.code], [409, 'VERSION_MISMATCH']);
    const stored = await storedRun(w.p, run.runId);
    assert.deepEqual([stored.state, stored.error?.code, stored.leaseOwner], ['REJECTED', 'VERSION_MISMATCH', null]);
    assert.equal(await w.p.redis.get(Keys.active('t2_alice')), undefined);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    const again = await submit(w.app, submission);
    assert.deepEqual([again.status, again.body.code], [409, 'VERSION_MISMATCH'], 'the stored rejection is returned');
  });
});

describe('POST /api/runs/submit: run lifecycle', () => {
  it('answers a too-early submission with the remaining delay and changes nothing (R07)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt) - 1_250);
    const body = submissionBody(run, framesOf('banking'));
    const early = await submit(w.app, body);
    assert.equal(early.status, 425);
    assert.deepEqual(early.body, { code: 'RUN_TOO_EARLY', message: 'This round has not finished yet.', retryable: true, retryAfterMs: 1_250 });
    const stored = await storedRun(w.p, run.runId);
    assert.deepEqual([stored.state, stored.startAt, stored.finishAt, stored.firstReceivedAt], ['ISSUED', ms(run.startAt), ms(run.finishAt), null]);
    w.p.clock.set(ms(run.finishAt));
    assert.equal((await submit(w.app, body)).status, 200);
  });

  it('rejects an abandoned run and leaves the ranking untouched (R13)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    assert.equal((await call(w.app, 'POST', '/api/runs/abandon', { runId: run.runId })).status, 200);
    w.p.clock.set(ms(run.finishAt));
    const res = await submit(w.app, submissionBody(run, framesOf('bridge')));
    assert.deepEqual([res.status, res.body.code], [410, 'RUN_EXPIRED']);
    assert.match(res.body.message, /abandoned/);
    assert.equal((await storedRun(w.p, run.runId)).state, 'ABANDONED');
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    assert.equal(await w.p.redis.get(Keys.profile('t2_alice')), undefined);
  });

  it('answers VERIFICATION_BUSY during a live lease and lets the same transcript reclaim an expired one (R11)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    const receivedAt = ms(run.finishAt) + 2_000;
    const frames = framesOf('capacity');
    // An interrupted verification: claimed, then the worker died.
    const stored = await storedRun(w.p, run.runId);
    await w.p.redis.set(
      Keys.run(run.runId),
      JSON.stringify({
        ...stored,
        state: 'VERIFYING',
        firstReceivedAt: receivedAt,
        inputHash: hashInputFrames(frames),
        leaseOwner: 'dead-worker',
        leaseExpiresAt: receivedAt + VERIFY_LEASE_MS,
      })
    );
    w.p.clock.set(receivedAt + 4_000);
    const busy = await submit(w.app, submissionBody(run, frames));
    assert.deepEqual(busy.body, {
      code: 'VERIFICATION_BUSY',
      message: 'This round is being verified. Check again shortly.',
      retryable: true,
      retryAfterMs: VERIFY_LEASE_MS - 4_000,
    });
    const conflicting = await submit(w.app, submissionBody(run, framesOf('bridge')));
    assert.equal(conflicting.body.code, 'SUBMISSION_CONFLICT', 'only the same transcript may recover it');

    w.p.clock.set(receivedAt + VERIFY_LEASE_MS);
    const recovered = await submit(w.app, submissionBody(run, frames));
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.score, 12);
    const after = await storedRun(w.p, run.runId);
    assert.deepEqual([after.state, after.firstReceivedAt], ['ACCEPTED', receivedAt], 'the original receipt time is kept');
  });

  it('ends an interrupted verification REJECTED once its processing deadline has passed', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    const receivedAt = ms(run.finishAt) + 1_000;
    const frames = framesOf('capacity');
    const stored = await storedRun(w.p, run.runId);
    await w.p.redis.set(
      Keys.run(run.runId),
      JSON.stringify({ ...stored, state: 'VERIFYING', firstReceivedAt: receivedAt, inputHash: hashInputFrames(frames), leaseOwner: 'x', leaseExpiresAt: receivedAt + VERIFY_LEASE_MS })
    );
    w.p.clock.set(receivedAt + PROCESSING_DEADLINE_MS);
    const status = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.equal(status.body.state, 'VERIFYING', 'still within the deadline (inclusive)');
    w.p.clock.set(receivedAt + PROCESSING_DEADLINE_MS + 1);
    const derived = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.deepEqual([derived.body.state, derived.body.error?.code], ['REJECTED', 'RUN_EXPIRED'], 'never indefinitely verifying');
    const late = await submit(w.app, submissionBody(run, frames));
    assert.deepEqual([late.status, late.body.code], [410, 'RUN_EXPIRED']);
    assert.equal((await storedRun(w.p, run.runId)).state, 'REJECTED');
    assert.equal(await w.p.redis.get(Keys.active('t2_alice')), undefined);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
  });

  it('reports a storage failure during acceptance as an error, never a verified success (R12)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt));
    const body = submissionBody(run, framesOf('banking'));
    // The claim's EXEC succeeds; the acceptance EXEC fails before applying.
    const exec = w.p.redis.watch;
    let watches = 0;
    w.p.redis.watch = async (...keys) => {
      watches += 1;
      if (watches === 2) w.p.redis.controls.failNextExec('before-apply');
      return exec(...keys);
    };
    const failed = await submit(w.app, body);
    assert.deepEqual([failed.status, failed.body.code, failed.body.retryable], [503, 'STORAGE_UNAVAILABLE', true]);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    const pending = await storedRun(w.p, run.runId);
    assert.deepEqual([pending.state, pending.leaseOwner], ['VERIFYING', null], 'the lease is released for a prompt retry');
    w.p.redis.watch = exec;
    const retried = await submit(w.app, body);
    assert.deepEqual([retried.status, retried.body.score], [200, 9]);
  });

  it('recovers the receipt when the acceptance response was lost after applying (R12, R09)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt));
    const body = submissionBody(run, framesOf('banking'));
    const watch = w.p.redis.watch;
    let watches = 0;
    w.p.redis.watch = async (...keys) => {
      watches += 1;
      if (watches === 2) w.p.redis.controls.failNextExec('after-apply');
      return watch(...keys);
    };
    const lost = await submit(w.app, body);
    assert.equal(lost.status, 503);
    w.p.redis.watch = watch;
    const status = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.equal(status.body.state, 'ACCEPTED');
    const retried = await submit(w.app, body);
    assert.deepEqual(retried.body, status.body.receipt);
    assert.equal(await w.p.redis.hGet(Keys.buckets(TODAY), '9'), '1', 'counted once');
  });

  it('limits submissions that reach verification to 6 per minute', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt) - 10_000);
    const body = submissionBody(run, framesOf('banking'));
    for (let i = 0; i < RATE_LIMITS.submit.max; i += 1) assert.equal((await submit(w.app, body)).body.code, 'RUN_TOO_EARLY');
    const limited = await submit(w.app, body);
    assert.deepEqual([limited.status, limited.body.code, limited.body.retryable], [429, 'RATE_LIMITED', true]);
    assert.ok((limited.body.retryAfterMs ?? 0) > 0);
  });
});

describe('GET /api/runs/:runId', () => {
  it("returns the caller's own run status with its challenge and day", async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    const issued = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.deepEqual(issued.body, {
      runId: run.runId,
      challengeId: w.today.manifest.challengeId,
      dayKey: TODAY,
      state: 'ISSUED',
      startAt: run.startAt,
      finishAt: run.finishAt,
      submitBy: run.submitBy,
      receipt: null,
      error: null,
    } satisfies RunStatusResponse);
    w.p.clock.set(ms(run.finishAt));
    const accepted = await submit(w.app, submissionBody(run, framesOf('banking')));
    const status = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.deepEqual([status.body.state, status.body.receipt], ['ACCEPTED', accepted.body]);
  });

  it('reveals nothing for malformed, missing or foreign run IDs and requires sign-in', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    for (const id of ['short', 'run99999999999999999999', '..%2F..%2Fetc']) {
      const res = await call<ApiError>(w.app, 'GET', `/api/runs/${id}`);
      assert.deepEqual([res.status, res.body.code], [404, 'RUN_NOT_FOUND'], id);
    }
    visit(w.p, w.today);
    assert.equal((await call<ApiError>(w.app, 'GET', `/api/runs/${run.runId}`)).body.code, 'AUTH_REQUIRED');
  });

  it('reports an unsubmitted run past submitBy as EXPIRED', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.submitBy) + 1);
    const res = await call<RunStatusResponse>(w.app, 'GET', `/api/runs/${run.runId}`);
    assert.deepEqual([res.body.state, res.body.error?.code], ['EXPIRED', 'RUN_EXPIRED']);
  });
});

