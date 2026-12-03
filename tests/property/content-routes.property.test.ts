import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { runAutopilot, verifyTranscript, type StrategyPlan } from '../../src/shared/challenges/index.ts';

const dir = new URL('../../content/dailies/', import.meta.url);
const dailies: DailyManifest[] = readdirSync(dir)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as DailyManifest);

/** Any plan at all, including nonsense orders and bridges that cannot be built yet. */
const scenario = fc.integer({ min: 0, max: dailies.length - 1 }).chain((i) => {
  const manifest = dailies[i]!;
  const ids = manifest.bridges.map((bridge) => bridge.id);
  const logIds = manifest.logs.map((log) => log.id);
  const plan = fc.record({
    builds: fc.shuffledSubarray(ids),
    timing: fc.constantFrom('first-chance' as const, 'after-first-deposit' as const),
    trips: fc.constantFrom('rate' as const, 'nearby' as const, 'capacity' as const, 'grove' as const),
    grove: fc.subarray(logIds, { maxLength: 20 }),
    marginTicks: fc.integer({ min: 0, max: 150 }),
  });
  return fc.tuple(fc.constant(manifest), plan.map((p): StrategyPlan => ({ name: 'arbitrary', ...p })));
});

describe('autopilot properties', () => {
  it('any plan on any daily yields 600 valid samples that pass check 9, deterministically', () => {
    fc.assert(
      fc.property(scenario, ([manifest, plan]) => {
        const run = runAutopilot(manifest, plan);
        assert.equal(run.frames.length, 600);
        assert.deepEqual(verifyTranscript(manifest, run.frames, run.summary, { invariantStride: 3 }), []);
        assert.deepEqual(runAutopilot(manifest, plan).frames, run.frames);
        for (const id of run.openBridges) assert.ok(plan.builds.includes(id));
        const charged = manifest.bridges.filter((b) => run.openBridges.includes(b.id)).reduce((sum, b) => sum + b.cost, 0);
        assert.ok(run.summary.spentLogs >= charged, 'every opened bridge was paid for');
        assert.ok(run.summary.score + run.summary.spentLogs <= manifest.logs.length);
      }),
      { numRuns: 40 }
    );
  });

  it('never strands carried logs: everything picked up is banked or spent by the end of the round', () => {
    fc.assert(
      fc.property(scenario, ([manifest, plan]) => {
        const run = runAutopilot(manifest, plan);
        const banked = run.marks.filter((mark) => mark.type === 'deposit').reduce((sum, mark) => sum + (mark.type === 'deposit' ? mark.count : 0), 0);
        assert.equal(banked, run.summary.score);
        // Everything picked up was either banked or spent: nothing was stranded at timeout.
        assert.equal(run.summary.pickups, run.summary.score + run.summary.spentLogs, `${plan.trips} margin ${plan.marginTicks}`);
      }),
      { numRuns: 40 }
    );
  });
});
