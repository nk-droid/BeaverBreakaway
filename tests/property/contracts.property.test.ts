import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  canonicalHash,
  canonicalJson,
  competitionState,
  dayKeyOf,
  dayStartMs,
  dayWindow,
  isoOf,
  parseIso,
  parseRunSubmission,
  receiptTiming,
  runWindow,
} from '../../src/shared/contracts/index.ts';

// Years 1970-2400 in milliseconds.
const instant = fc.integer({ min: 0, max: 13_569_465_600_000 });

describe('contract properties', () => {
  it('ISO formatting round-trips every instant and agrees with Date', () => {
    fc.assert(
      fc.property(instant, (ms) => {
        assert.equal(parseIso(isoOf(ms)), ms);
        assert.equal(isoOf(ms), new Date(ms).toISOString());
      })
    );
  });

  it('every instant lies inside exactly its own UTC day window', () => {
    fc.assert(
      fc.property(instant, (ms) => {
        const day = dayKeyOf(ms);
        const start = dayStartMs(day);
        assert.ok(start <= ms && ms < start + 86_400_000);
        assert.equal(competitionState(ms, dayWindow(day), false), 'OPEN');
      })
    );
  });

  it('a run window always classifies receipts monotonically', () => {
    fc.assert(
      fc.property(instant, fc.integer({ min: -100_000, max: 200_000 }), (issued, offset) => {
        const run = runWindow(issued);
        const t = run.finishAt + offset;
        const timing = receiptTiming(run, t);
        if (t < run.finishAt) assert.equal(timing, 'TOO_EARLY');
        else if (t <= run.submitBy) assert.equal(timing, 'TIMELY');
        else assert.equal(timing, 'EXPIRED');
      })
    );
  });

  it('canonical hashing ignores key order', () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 8 }), fc.integer()), (dict) => {
        const reversed = Object.fromEntries(Object.entries(dict).reverse());
        assert.equal(canonicalJson(dict), canonicalJson(reversed));
        assert.equal(canonicalHash(dict), canonicalHash(reversed));
      })
    );
  });

  it('submission validation never accepts arbitrary junk frames', () => {
    fc.assert(
      fc.property(fc.array(fc.anything(), { maxLength: 650 }), (frames) => {
        const raw = JSON.stringify({ runId: 'abcdefghijklmnop', contentHash: '0'.repeat(64), rulesVersion: 'bb-rules-1', frames });
        const result = parseRunSubmission(raw);
        if (result.ok) {
          assert.equal(result.value.frames.length, 600);
          result.value.frames.forEach((f, i) => assert.equal(f.sample, i));
        }
      }),
      { numRuns: 200 }
    );
  });
});
