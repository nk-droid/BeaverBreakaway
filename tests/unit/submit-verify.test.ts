import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { idleFrames } from '../../src/shared/contracts/api.ts';
import type { RunSummary } from '../../src/shared/contracts/engine.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import type { RunRecord } from '../../src/shared/contracts/storage.ts';
import { dayWindow, runWindow } from '../../src/shared/contracts/time.ts';
import { effectiveRun, verifyTranscript } from '../../src/server/services/verify.ts';
import { busyScript, decodeRuns, loadM0, type SampleRun } from '../fixtures/replays/support.ts';

type Golden = {
  name: string;
  manifest: { path: string } | { inline: DailyManifest };
  frames: SampleRun[];
  expectedSummary: RunSummary;
};

const dir = new URL('../fixtures/replays/', import.meta.url);
const goldens = readdirSync(dir)
  .filter((file) => file.endsWith('.json'))
  .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Golden);
const manifestOf = (golden: Golden): DailyManifest => ('inline' in golden.manifest ? golden.manifest.inline : loadM0());

describe('verifyTranscript', () => {
  for (const golden of goldens) {
    it(`derives the pinned summary for ${golden.name}`, () => {
      const manifest = manifestOf(golden);
      const verdict = verifyTranscript(manifest, manifest, decodeRuns(golden.frames));
      assert.ok(verdict.ok, JSON.stringify(verdict));
      assert.deepEqual(verdict.summary, golden.expectedSummary);
    });
  }

  it('accepts runs that open bridges (the invariant check sees the opened terrain)', () => {
    const opened = goldens.filter((g) => g.expectedSummary.bridgesBuilt > 0);
    assert.ok(opened.length >= 2);
    for (const golden of opened) assert.ok(verifyTranscript(manifestOf(golden), manifestOf(golden), decodeRuns(golden.frames)).ok);
  });

  it('derives a zero score for an idle transcript', () => {
    const m0 = loadM0();
    const verdict = verifyTranscript(m0, m0, idleFrames());
    assert.ok(verdict.ok);
    assert.equal(verdict.summary.score, 0);
  });

  it('never rejects a legal transcript, however erratic (R08: the engine decides what happened)', () => {
    for (const golden of goldens) {
      const manifest = manifestOf(golden);
      for (let seed = 1; seed <= 15; seed += 1) {
        const verdict = verifyTranscript(manifest, manifest, busyScript(seed * 7919));
        assert.ok(verdict.ok, `${golden.name} seed ${seed}: ${JSON.stringify(verdict)}`);
        assert.ok(verdict.summary.score <= manifest.logs.length);
      }
    }
  });

  it('refuses a run bound to another manifest version', () => {
    const m0 = loadM0();
    const verdict = verifyTranscript(m0, { contentHash: 'f'.repeat(64), rulesVersion: m0.rulesVersion }, idleFrames());
    assert.deepEqual(verdict.ok ? null : verdict.error.code, 'VERSION_MISMATCH');
  });

  it('refuses a malformed transcript that bypassed request validation', () => {
    const m0 = loadM0();
    const frames = idleFrames().slice(0, 599);
    const verdict = verifyTranscript(m0, m0, frames);
    assert.deepEqual(verdict.ok ? null : verdict.error.code, 'INPUT_INVALID');
  });
});

describe('effectiveRun (derived terminal states)', () => {
  const issuedAt = dayWindow('2026-12-10').opensAt + 3_600_000;
  const run: RunRecord = {
    runId: 'run00000000000000000001',
    userId: 't2_alice',
    postId: 't3_post',
    dayKey: '2026-12-10',
    challengeId: 'bb-2026-12-10',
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
  };

  it('reports an ISSUED run past submitBy as EXPIRED', () => {
    assert.equal(effectiveRun(run, run.submitBy).state, 'ISSUED');
    const late = effectiveRun(run, run.submitBy + 1);
    assert.deepEqual([late.state, late.error?.code], ['EXPIRED', 'RUN_EXPIRED']);
  });

  it('reports a VERIFYING run past its verification deadline as REJECTED, never indefinitely verifying', () => {
    const verifying: RunRecord = { ...run, state: 'VERIFYING', firstReceivedAt: run.finishAt, inputHash: 'b'.repeat(64) };
    assert.equal(effectiveRun(verifying, run.finishAt + 30_000).state, 'VERIFYING');
    const stuck = effectiveRun(verifying, run.finishAt + 30_001);
    assert.deepEqual([stuck.state, stuck.error?.code], ['REJECTED', 'RUN_EXPIRED']);
  });

  it('leaves settled runs alone', () => {
    for (const state of ['ACCEPTED', 'REJECTED', 'ABANDONED', 'EXPIRED'] as const) {
      assert.equal(effectiveRun({ ...run, state }, run.submitBy + 99_999).state, state);
    }
  });
});
