import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StickBuildGesture, DOUBLE_TAP_MS, TAP_MAX_MS } from '../../src/client/input/stick-build.ts';

describe('double-tap joystick build', () => {
  const tap = (g: StickBuildGesture, at: number, x = 50, y = 50, held = 60): boolean => {
    g.down(1, x, y, at);
    return g.up(1, x, y, at + held);
  };
  it('a single tap does nothing; each deliberate pair generates exactly one build', () => {
    const g = new StickBuildGesture();
    assert.equal(tap(g, 0), false);
    assert.equal(tap(g, 130), true);
    assert.equal(tap(g, 260), false);
    assert.equal(tap(g, 390), true);
  });
  it('rejects dragging, a drag that returns to centre, holds, distant taps and stale pairs', () => {
    const g = new StickBuildGesture();
    tap(g, 0);
    g.down(1, 50, 50, 130);
    g.move(1, 80, 50);
    g.move(1, 50, 50);
    assert.equal(g.up(1, 50, 50, 200), false);
    assert.equal(tap(g, 250), false);
    assert.equal(tap(g, 350, 50, 50, TAP_MAX_MS + 1), false);
    assert.equal(tap(g, 700), false);
    assert.equal(tap(g, 830, 100, 100), false);
    assert.equal(tap(g, 830 + DOUBLE_TAP_MS + 100, 100, 100), false);
  });
  it('cancel, pause/reset and multi-touch cannot complete an old pair', () => {
    const g = new StickBuildGesture();
    tap(g, 0);
    g.reset();
    assert.equal(tap(g, 130), false);
    g.down(1, 50, 50, 250);
    g.down(2, 50, 50, 260);
    assert.equal(g.up(1, 50, 50, 290), false);
    assert.equal(tap(g, 350), false);
  });
});
