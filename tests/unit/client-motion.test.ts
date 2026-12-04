/**
 * The playfield's motion maths (presentation only): the pose smoother
 * draws ordinary motion exactly where interpolation puts it, glides over a
 * jump such as a live rollback correction, snaps past its limit and is
 * exact under reduced motion; the squash spring settles; the easings meet
 * their ends.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { ease, easeInOutCubic, easeOutBack, easeOutCubic, PoseSmoother, Spring } from '../../src/client/game/motion.ts';

const SPEED = 128 * 30;
const smoother = (): PoseSmoother => new PoseSmoother({ maxSpeed: SPEED, snap: 3 * 1024 });

describe('PoseSmoother', () => {
  it('draws motion at the engine speed exactly on target, at any frame rate', () => {
    fc.assert(
      fc.property(fc.integer({ min: 30, max: 144 }), fc.double({ min: 0, max: Math.PI * 2, noNaN: true }), (fps, heading) => {
        const s = smoother();
        const dt = 1000 / fps;
        let x = 5000;
        let y = 5000;
        s.update({ x, y }, dt);
        for (let i = 0; i < 60; i += 1) {
          x += (Math.cos(heading) * SPEED * dt) / 1000;
          y += (Math.sin(heading) * SPEED * dt) / 1000;
          const drawn = s.update({ x, y }, dt);
          assert.equal(drawn.x, x);
          assert.equal(drawn.y, y);
        }
      })
    );
  });

  it('glides over a correction instead of snapping, and catches up within a few hundred ms', () => {
    const s = smoother();
    s.update({ x: 0, y: 0 }, 16);
    // A rollback moves the target a tile and a half at once.
    const target = { x: 1536, y: 0 };
    const first = s.update(target, 16);
    assert.ok(first.x > 0 && first.x < 600, `moved part of the way (${first.x})`);
    let drawn = first;
    let ms = 16;
    while (Math.abs(drawn.x - target.x) > 0.5 && ms < 2000) {
      drawn = s.update(target, 16);
      ms += 16;
    }
    assert.ok(ms <= 700, `settled after ${ms} ms`);
    assert.equal(drawn.x, target.x);
  });

  it('keeps pace with a moving target while absorbing a correction', () => {
    const s = smoother();
    s.update({ x: 0, y: 0 }, 16);
    let x = 800;
    let last = s.update({ x, y: 0 }, 16).x;
    for (let i = 0; i < 40; i += 1) {
      x += (SPEED * 16) / 1000;
      const drawn = s.update({ x, y: 0 }, 16).x;
      assert.ok(drawn >= last, 'never moves backwards');
      last = drawn;
    }
    assert.ok(Math.abs(last - x) < 1, `caught up (${x - last} behind)`);
  });

  it('snaps past its limit, and is exact under reduced motion', () => {
    const s = smoother();
    s.update({ x: 0, y: 0 }, 16);
    assert.deepEqual(s.update({ x: 5000, y: 0 }, 16), { x: 5000, y: 0 });
    const r = smoother();
    r.update({ x: 0, y: 0 }, 16);
    assert.deepEqual(r.update({ x: 1500, y: 700 }, 16, true), { x: 1500, y: 700 });
  });
});

describe('Spring', () => {
  it('rebounds once and settles to rest', () => {
    const spring = new Spring(300, 15);
    spring.kick(1.2);
    let peak = 0;
    let crossed = false;
    for (let t = 0; t < 1500; t += 16) {
      const v = spring.step(16);
      peak = Math.max(peak, v);
      if (v < 0) crossed = true;
    }
    assert.ok(peak > 0.03 && peak < 0.08, `a small stretch (${peak})`);
    assert.ok(crossed, 'one small rebound');
    assert.equal(spring.value, 0);
  });
});

describe('easings', () => {
  it('meet their ends', () => {
    for (const f of [easeOutCubic, easeInOutCubic, easeOutBack]) {
      assert.ok(Math.abs(f(0)) < 1e-9);
      assert.ok(Math.abs(f(1) - 1) < 1e-9);
    }
    assert.ok(easeOutBack(0.7) > 1, 'back-out overshoots before settling');
    assert.equal(ease(10, 0, 0, 100), 10);
    assert.ok(ease(10, 0, 100, 100) < 4);
  });
});
