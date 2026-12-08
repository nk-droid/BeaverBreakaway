import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DEFAULT_SCHEDULE, planBatch } from '../../src/shared/challenges/batch.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { addDays } from '../../src/shared/contracts/time.ts';

const LAUNCH = '2026-12-05';

describe('batch planner', () => {
  it('starts the rotation on the anchor day as Daily #1, in the launch-week order', () => {
    const plan = planBatch({ startDay: LAUNCH, days: 7, anchorDay: LAUNCH });
    assert.deepEqual(plan.map((s) => s.templateId), DEFAULT_SCHEDULE.slice(0, 7));
    assert.deepEqual(plan.map((s) => s.dailyNumber), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(plan.map((s) => s.dayKey), Array.from({ length: 7 }, (_, i) => addDays(LAUNCH, i)));
  });

  it('ships more than 90 unique daily templates and gives each a distinct day across a full rotation', () => {
    assert.ok(DEFAULT_SCHEDULE.length > 90);
    assert.equal(DEFAULT_SCHEDULE.length, 98);
    assert.equal(new Set(DEFAULT_SCHEDULE).size, 98);
    const full = planBatch({ startDay: LAUNCH, days: 98, anchorDay: LAUNCH });
    assert.deepEqual(full.map((s) => s.templateId), [...DEFAULT_SCHEDULE]);
    const wrapped = planBatch({ startDay: LAUNCH, days: 99, anchorDay: LAUNCH });
    assert.equal(wrapped[98]?.templateId, DEFAULT_SCHEDULE[0]);
  });

  it('gives a day the same template however the batch is started, and wraps around', () => {
    const full = planBatch({ startDay: LAUNCH, days: 16, anchorDay: LAUNCH });
    const later = planBatch({ startDay: addDays(LAUNCH, 3), days: 13, anchorDay: LAUNCH });
    assert.deepEqual(later, full.slice(3));
    assert.equal(full[7]?.templateId, DEFAULT_SCHEDULE[7]);
    assert.equal(full[15]?.dailyNumber, 16);
  });

  it('marks days before the anchor with a daily number below 1 and still picks a template', () => {
    const [early] = planBatch({ startDay: addDays(LAUNCH, -1), days: 1, anchorDay: LAUNCH });
    assert.equal(early?.dailyNumber, 0);
    assert.equal(early?.templateId, DEFAULT_SCHEDULE[DEFAULT_SCHEDULE.length - 1]);
  });

  it('agrees with the committed launch-week dailies', () => {
    const dir = new URL('../../content/dailies/', import.meta.url);
    const manifests = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as DailyManifest);
    const plan = planBatch({ startDay: LAUNCH, days: manifests.length, anchorDay: LAUNCH });
    assert.deepEqual(
      manifests.map((m) => [m.dayKey, m.dailyNumber, m.templateId]),
      plan.map((s) => [s.dayKey, s.dailyNumber, s.templateId])
    );
  });

  it('handles empty input', () => {
    assert.deepEqual(planBatch({ startDay: LAUNCH, days: 0, anchorDay: LAUNCH }), []);
    assert.deepEqual(planBatch({ startDay: LAUNCH, days: 3, anchorDay: LAUNCH, schedule: [] }), []);
  });
});
