/**
 * Live-match effects (art lane): the bonk's timeline and its still,
 * reduced-motion version; the scatter arc from the train to the landing
 * point, timed to the pickup lock; and the TAKEN badge's tap, which
 * reduced motion holds.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BONK, bonkFrame, SCATTER_TICKS, scatterArc, scatterFrame, takenBadgeFrame } from '../../src/client/game/art/bumps.ts';
import { TILT } from '../../src/client/game/art/geometry.ts';
import { LIVE_RULES } from '../../src/shared/contracts/live.ts';

describe('the bonk', () => {
  it('pops a star, pushes a puff out behind each beaver and recoils them, then ends', () => {
    const early = bonkFrame(60, false, { x: 3, y: 4 });
    assert.equal(early.puffs.length, 2);
    assert.ok(early.recoil > 0, 'the beavers are nudged apart');
    const a = early.puffs[0]!;
    const b = early.puffs[1]!;
    assert.ok(Math.abs(a.dx / a.dy - 3 / 4) < 1e-9 && a.dx < 0 && b.dx > 0, 'along the bump, one each way');
    const peak = Math.max(...Array.from({ length: 30 }, (_, i) => bonkFrame(i * 15, false).star.scale));
    assert.ok(peak > 1.1, 'the star overshoots before it settles');
    assert.ok(early.ring.scale > 0.35 && early.ring.alpha > 0, 'shockwave ring expands and is visible early');
    assert.ok(early.flash > 0 && bonkFrame(BONK.ms * 0.5, false).flash === 0, 'impact flash decays quickly');
    assert.equal(bonkFrame(BONK.ms * 0.8, false).recoil, 0, 'the recoil is over before the star fades');
    const end = bonkFrame(BONK.ms, false);
    assert.equal(end.done, true);
    assert.equal(end.star.alpha, 0);
    assert.equal(end.ring.alpha, 0);
    assert.ok(end.puffs.every((p) => p.alpha === 0));
  });

  it('under reduced motion just shows the star, still, and fades it', () => {
    for (let ms = 0; ms <= BONK.ms; ms += 25) {
      const f = bonkFrame(ms, true, { x: 1, y: 0 });
      assert.deepEqual([f.star.scale, f.star.rotation, f.recoil, f.puffs.length], [1, 0, 0, 0], `at ${ms} ms`);
    }
    assert.equal(bonkFrame(0, true).star.alpha, 1);
    assert.ok(bonkFrame(BONK.ms * 0.9, true).star.alpha < 1);
    assert.equal(bonkFrame(BONK.ms, true).star.alpha, 0);
  });
});

describe('the scatter', () => {
  it('flies for exactly the pickup lock, so a log lands the tick it can be taken', () => {
    assert.equal(SCATTER_TICKS, LIVE_RULES.scatterLockTicks);
    assert.equal(scatterArc({ x: 0, y: 0 }, { x: 96, y: 0 }).ticks, SCATTER_TICKS);
    assert.equal(scatterFrame(scatterArc({ x: 0, y: 0 }, { x: 96, y: 0 }), SCATTER_TICKS - 0.01, false).landed, false);
    assert.equal(scatterFrame(scatterArc({ x: 0, y: 0 }, { x: 96, y: 0 }), SCATTER_TICKS, false).landed, true);
  });

  it('arcs from the train to the landing point, highest halfway, spinning the way it goes', () => {
    const from = { x: 200, y: 300 };
    const to = { x: 296, y: 340 };
    const arc = scatterArc(from, to);
    const start = arc.at(0);
    const end = arc.at(1);
    assert.deepEqual([start.x, start.y, start.height], [from.x, from.y, 0]);
    assert.deepEqual([end.x, end.y, end.height], [to.x, to.y, 0]);
    assert.ok(Math.abs(arc.at(0.5).height - arc.apex) < 1e-9);
    assert.ok(Math.abs(arc.at(0.5).lift - arc.apex * TILT.height) < 1e-9, 'lift is the height seen by the tilted camera');
    assert.ok(arc.at(0.5).shadow < arc.at(0).shadow, 'the shadow shrinks while the log is high');
    assert.ok(arc.spin > 0);
    assert.ok(scatterArc(to, from).spin < 0, 'logs flying west spin the other way');
    // The apex grows with the throw, within bounds.
    assert.equal(scatterArc({ x: 0, y: 0 }, { x: 10, y: 0 }).apex, 18);
    assert.equal(scatterArc({ x: 0, y: 0 }, { x: 500, y: 0 }).apex, 56);
    const path = arc.path(8);
    assert.equal(path.length, 9);
    assert.deepEqual(path[0], from);
    assert.deepEqual(path[8], to);
    assert.ok(path[4]!.y < from.y && path[4]!.y < to.y, 'the path rises above both ends on screen');
  });

  it('under reduced motion puts the log straight at its landing point and fades it in over the lock', () => {
    const arc = scatterArc({ x: 0, y: 0 }, { x: 96, y: 48 });
    let alpha = 0;
    for (let tick = 0; tick <= SCATTER_TICKS; tick += 1) {
      const f = scatterFrame(arc, tick, true);
      assert.deepEqual([f.x, f.y, f.lift, f.height], [96, 48, 0, 0], `tick ${tick}`);
      assert.ok(f.alpha > alpha || (tick === 0 && f.alpha > 0));
      alpha = f.alpha;
    }
    assert.equal(scatterFrame(arc, SCATTER_TICKS, true).alpha, 1);
  });
});

describe('the TAKEN badge', () => {
  it('taps its mallet, and holds still under reduced motion', () => {
    const frames = new Set(Array.from({ length: 20 }, (_, i) => takenBadgeFrame(i * 110, false).frame));
    assert.deepEqual([...frames].sort(), [0, 1]);
    for (let ms = 0; ms < 2000; ms += 90) assert.deepEqual(takenBadgeFrame(ms, true), { frame: 0, bob: 0 });
  });
});
