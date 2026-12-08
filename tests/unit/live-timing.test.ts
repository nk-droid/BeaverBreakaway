import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIVE_RULES, sampleDeadline, sampleFinalAt } from '../../src/shared/contracts/live.ts';
import { RUN_MS } from '../../src/shared/contracts/time.ts';
import { confirmedThrough, liveResultAt } from '../../src/server/services/live.ts';

const START = 1_765_368_000_000;

describe('live sample finality (D-042)', () => {
  it('makes a sample final one commit margin after its deadline', () => {
    assert.equal(LIVE_RULES.commitMarginMs, 1_000);
    assert.equal(sampleDeadline(START, 0), START + 2_000);
    assert.equal(sampleFinalAt(START, 0), START + 3_000);
    assert.equal(sampleFinalAt(START, 599), START + 59_900 + 2_000 + 1_000);
  });

  it('leaves every accepted write time to land before it is final', () => {
    // The server only starts a commit up to half the margin after the deadline.
    for (const sample of [0, 1, 300, 599]) {
      assert.ok(sampleDeadline(START, sample) + LIVE_RULES.commitMarginMs / 2 < sampleFinalAt(START, sample));
    }
  });

  it('computes results only after the last sample is final', () => {
    assert.equal(LIVE_RULES.resultDelayMs, 3_200);
    assert.equal(liveResultAt(START), START + RUN_MS + 3_200);
    assert.ok(liveResultAt(START) >= sampleFinalAt(START, 599));
    assert.ok(START + RUN_MS + LIVE_RULES.resultDelayMs >= sampleFinalAt(START, 599), 'holds for the contract values alone');
  });

  it('confirms a sample only after its final instant, never at its deadline', () => {
    assert.equal(confirmedThrough(START, sampleDeadline(START, 0) + 1), -1, 'past the deadline is not final');
    assert.equal(confirmedThrough(START, sampleFinalAt(START, 0)), -1);
    assert.equal(confirmedThrough(START, sampleFinalAt(START, 0) + 1), 0);
    assert.equal(confirmedThrough(START, sampleFinalAt(START, 7) + 1), 7);
    assert.equal(confirmedThrough(START, sampleFinalAt(START, 599) + 1), 599);
    assert.equal(confirmedThrough(START, liveResultAt(START) + 60_000), 599);
    for (let k = 0; k < 600; k += 37) {
      const at = sampleFinalAt(START, k);
      assert.equal(confirmedThrough(START, at), k - 1);
      assert.equal(confirmedThrough(START, at + 1), k);
    }
  });
});
