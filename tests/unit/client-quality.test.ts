import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FrameBudget, QUALITY_LIMITS } from '../../src/client/game/quality.ts';
import { renderSize } from '../../src/client/game/viewport.ts';

describe('adaptive rendering', () => {
  it('starts touch devices lighter while leaving HUD/CSS size independent of backing pixels', () => {
    const high = renderSize(390, 844, 3, new FrameBudget(false).quality);
    const touch = renderSize(390, 844, 3, new FrameBudget(true).quality);
    assert.equal(touch.width, 390);
    assert.equal(touch.height, 844);
    assert.ok(touch.width * touch.height < high.width * high.height * 0.6);
    assert.ok(touch.width * touch.height <= QUALITY_LIMITS.low.pixels);
  });

  it('sustained dropped frames lower quality without bouncing back during the round', () => {
    const budget = new FrameBudget(false);
    const changes: string[] = [];
    for (let t = 0; t < 8000; t += 34) if (budget.observe(t)) changes.push(`${budget.quality}:${budget.fps}`);
    assert.deepEqual(changes, ['balanced:60', 'low:60', 'low:30']);
    for (let t = 8000; t < 60_000; t += 16) assert.equal(budget.observe(t), false);
    assert.equal(budget.quality, 'low');
  });

  it('reduces sustained 50 FPS load and selects a stable 30 FPS after effects/resolution reductions', () => {
    const budget = new FrameBudget(false);
    for (let t = 0; t < 9000; t += 20) budget.observe(t);
    assert.equal(budget.quality, 'low');
    assert.equal(budget.fps, 30);
    for (let t = 7000; t < 60_000; t += 1000 / 30) assert.equal(budget.observe(t), false);
  });

  it('reacts promptly even at 5 FPS and supports a persisted performance preset', () => {
    const budget = new FrameBudget(true);
    for (let t = 0; t < 6500; t += 200) budget.observe(t);
    assert.equal(budget.fps, 30);
    const manual = new FrameBudget(false, true);
    assert.equal(manual.quality, 'low');
    assert.equal(manual.fps, 30);
  });

  it('keeps mobile 60/90/120/144 Hz frame streams at 60 FPS with the lean graphics budget', () => {
    for (const hz of [60, 90, 120, 144]) {
      const budget = new FrameBudget(true);
      for (let t = 0; t < 20_000; t += 1000 / hz) budget.observe(t);
      assert.equal(budget.quality, 'low');
      assert.equal(budget.fps, 60);
    }
  });

  it('ignores startup, isolated hitches and background gaps instead of sacrificing quality', () => {
    const budget = new FrameBudget(false);
    for (let t = 0; t < 10_000; t += 16) budget.observe(t);
    budget.observe(10_080);
    for (let t = 10_096; t < 14_000; t += 16) budget.observe(t);
    budget.observe(15_000, true);
    budget.observe(30_000);
    for (let t = 30_016; t < 35_000; t += 16) budget.observe(t);
    assert.equal(budget.quality, 'high');
  });

  it('does not mistake capped 60 FPS cadence on 90/144 Hz displays for overload', () => {
    for (const intervals of [[1000 / 90, 2000 / 90], [2000 / 144, 2000 / 144, 3000 / 144, 2000 / 144, 3000 / 144]]) {
      const budget = new FrameBudget(true);
      let now = 0;
      budget.observe(now);
      for (let i = 0; i < 1200; i++) { now += intervals[i % intervals.length]!; budget.observe(now); }
      assert.equal(budget.quality, 'low');
      assert.equal(budget.fps, 60);
    }
  });
});
