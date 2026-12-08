/**
 * The follow camera's maths (D-039): which fields zoom, how far, the follow
 * itself (look-ahead, easing, world clamping, reduced motion), the opening
 * overview and the edge pin for an off-screen lodge. Presentation only; the
 * browser tests check that the round itself never notices any of it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  FOLLOW_TILE_PX,
  FULL_VIEW_MIN_TILE_PX,
  FollowCamera,
  INTRO_DONE_MS,
  INTRO_EASE_FROM_MS,
  MIN_TILES_ACROSS,
  approach,
  chooseView,
  clampCentre,
  edgePin,
  fullViewMinField,
  inRect,
  introProgress,
  lookAhead,
} from '../../src/client/game/camera.ts';
import { FULL_VIEW_FIELD } from '../../src/client/shell/device.ts';

const WORLD = { width: 1536, height: 1536 };
const TILE = 64;
const camera = (width: number, height: number, reduced = false, ratio = 1): FollowCamera => {
  const cam = new FollowCamera({ world: WORLD, tileWorldPx: TILE, reducedMotion: () => reduced });
  cam.resize(width, height, ratio);
  return cam;
};
const close = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;

describe('view choice', () => {
  it('keeps the whole world when tiles would be at least 25 CSS px, and follows below that', () => {
    assert.equal(fullViewMinField(), 24 * FULL_VIEW_MIN_TILE_PX);
    assert.equal(FULL_VIEW_FIELD, fullViewMinField(), 'the play layout zooms exactly the fields the camera follows on');
    assert.equal(chooseView(600, 600).mode, 'full');
    assert.equal(chooseView(599, 599).mode, 'follow');
    for (const [w, h] of [[796, 796], [812, 812], [723, 723], [612, 612]] as const) {
      const view = chooseView(w, h);
      assert.equal(view.mode, 'full', `${w}x${h}`);
      assert.ok(close(view.tilePx, Math.min(w, h) / 24));
    }
  });

  it('rectangular touch viewports cover the screen without exposing space beyond the world', () => {
    for (const [w, h] of [[390, 844], [844, 390], [768, 1024], [1180, 820], [1000, 700]]) {
      const view = chooseView(w!, h!);
      assert.equal(view.mode, 'follow');
      assert.ok(Math.max(w!, h!) / view.tilePx <= 24 + 1e-9);
    }
  });

  it('phones see about 11 to 13 tiles across the short side at about 30 CSS px a tile', () => {
    // Portrait (366 x 548), landscape (444 x 316), a small phone (336 x 468) and the old square fields.
    for (const [w, h] of [[366, 548], [444, 316], [336, 468], [366, 366], [316, 316], [340, 340]] as const) {
      const view = chooseView(w, h);
      assert.equal(view.mode, 'follow', `${w}x${h}`);
      const across = Math.min(w, h) / view.tilePx;
      assert.ok(across >= MIN_TILES_ACROSS - 1e-9 && across <= 13.1, `${w}x${h}: ${across.toFixed(2)} tiles across`);
      assert.ok(view.tilePx >= 27 && view.tilePx <= FOLLOW_TILE_PX + 1e-9, `${w}x${h}: ${view.tilePx.toFixed(1)} px a tile`);
    }
  });

  it('never shows past the world on the long side, and never fewer than 11 tiles unless that would', () => {
    fc.assert(
      fc.property(fc.integer({ min: 100, max: 2400 }), fc.integer({ min: 100, max: 2400 }), (w, h) => {
        const view = chooseView(w, h);
        const short = Math.min(w, h);
        const long = Math.max(w, h);
        if (view.mode === 'full') {
          assert.ok(short >= fullViewMinField());
          return;
        }
        assert.ok(long / view.tilePx <= 24 + 1e-9, 'long side inside the world');
        assert.ok(short / view.tilePx >= Math.min(MIN_TILES_ACROSS, (short * 24) / long) - 1e-9);
        assert.ok(view.tilePx <= Math.max(FOLLOW_TILE_PX, long / 24) + 1e-9);
      })
    );
  });
});

describe('follow maths', () => {
  it('clamps the centre so the view stays inside the world, centring an axis it covers', () => {
    fc.assert(
      fc.property(fc.double({ min: -500, max: 2000, noNaN: true }), fc.double({ min: -500, max: 2000, noNaN: true }), fc.integer({ min: 50, max: 2000 }), fc.integer({ min: 50, max: 2000 }), (x, y, vw, vh) => {
        const c = clampCentre({ x, y }, { width: vw, height: vh }, WORLD);
        if (vw >= WORLD.width) assert.equal(c.x, WORLD.width / 2);
        else assert.ok(c.x - vw / 2 >= -1e-9 && c.x + vw / 2 <= WORLD.width + 1e-9);
        if (vh >= WORLD.height) assert.equal(c.y, WORLD.height / 2);
        else assert.ok(c.y - vh / 2 >= -1e-9 && c.y + vh / 2 <= WORLD.height + 1e-9);
      })
    );
  });

  it('looks ahead in the direction of travel, capped to a share of the view', () => {
    const view = { width: 780, height: 1170 };
    const east = lookAhead({ x: 240, y: 0 }, view);
    assert.ok(east.x > 100 && east.y === 0);
    const huge = lookAhead({ x: -1e6, y: 1e6 }, view);
    assert.ok(close(huge.x, -view.width * 0.22) && close(huge.y, view.height * 0.22));
    assert.deepEqual(lookAhead({ x: 0, y: 0 }, view), { x: 0, y: 0 });
  });

  it('eases exponentially: never past the target, and the same over one step or many', () => {
    fc.assert(
      fc.property(fc.double({ min: -1000, max: 1000, noNaN: true }), fc.double({ min: -1000, max: 1000, noNaN: true }), fc.double({ min: 0, max: 500, noNaN: true }), (from, to, dt) => {
        const v = approach(from, to, dt, 240);
        assert.ok(Math.min(from, to) - 1e-9 <= v && v <= Math.max(from, to) + 1e-9);
        const halves = approach(approach(from, to, dt / 2, 240), to, dt / 2, 240);
        assert.ok(Math.abs(halves - v) < 1e-6);
      })
    );
    assert.equal(approach(5, 10, 0, 240), 5);
    assert.equal(approach(5, 10, 16, 0), 10);
  });
});

describe('opening overview', () => {
  it('shows the whole map, eases in, and is fully following before tick 0', () => {
    const start = 10_000;
    assert.equal(introProgress(start - 5_000, start, false), 0);
    assert.equal(introProgress(start - INTRO_EASE_FROM_MS, start, false), 0);
    assert.equal(introProgress(start - INTRO_DONE_MS, start, false), 1);
    assert.equal(introProgress(start, start, false), 1);
    assert.equal(introProgress(start + 30_000, start, false), 1);
    let last = 0;
    for (let t = start - 3_000; t <= start; t += 50) {
      const p = introProgress(t, start, false);
      assert.ok(p >= last, 'monotonic');
      last = p;
    }
  });

  it('is skipped under reduced motion', () => {
    assert.equal(introProgress(0, 10_000, true), 1);
  });
});

describe('edge pin', () => {
  const view = { x: 100, y: 200, width: 400, height: 600 };

  it('is null while the target is on screen', () => {
    assert.equal(edgePin(view, { x: 300, y: 500 }, 20), null);
    assert.equal(edgePin(view, { x: 105, y: 500 }, 20, null, -30), null, 'a negative margin counts a target just past the edge');
  });

  it('sits on the inset edge along the ray to an off-screen target and points at it', () => {
    fc.assert(
      fc.property(fc.double({ min: -3000, max: 3000, noNaN: true }), fc.double({ min: -3000, max: 3000, noNaN: true }), (x, y) => {
        const target = { x, y };
        const pin = edgePin(view, target, 20);
        if (inRect(target, view, 10)) {
          assert.equal(pin, null);
          return;
        }
        assert.ok(pin);
        const inner = { x: view.x + 20, y: view.y + 20, width: view.width - 40, height: view.height - 40 };
        assert.ok(inRect(pin, inner, -1e-6), 'inside the inset rectangle');
        const onEdge = close(pin.x, inner.x, 1e-6) || close(pin.x, inner.x + inner.width, 1e-6) || close(pin.y, inner.y, 1e-6) || close(pin.y, inner.y + inner.height, 1e-6);
        assert.ok(onEdge, 'on its edge');
        assert.ok(close(pin.angle, Math.atan2(y - pin.y, x - pin.x)));
      })
    );
  });

  it('slides out from under a corner overlay', () => {
    const overlay = { x: 380, y: 200, width: 120, height: 120 };
    // Up and to the right: straight out through the overlay's corner.
    const pin = edgePin(view, { x: 2000, y: -1500 }, 20, overlay);
    assert.ok(pin);
    const pad = 20;
    const under = pin.x > overlay.x - pad && pin.x < overlay.x + overlay.width + pad && pin.y > overlay.y - pad && pin.y < overlay.y + overlay.height + pad;
    assert.equal(under, false, `pin at ${pin.x.toFixed(0)},${pin.y.toFixed(0)} clears the overlay`);
    assert.ok(inRect(pin, view), 'still on screen');
  });
});

describe('FollowCamera', () => {
  it('changing only backing resolution preserves the follow centre and world view', () => {
    const cam = camera(390, 844, false, 1.5);
    cam.update({ x: 400, y: 700 }, 16);
    const before = cam.update({ x: 900, y: 700 }, 16);
    cam.resize(390, 844, 1);
    const after = cam.update({ x: 900, y: 700 }, 0);
    assert.deepEqual(after.centre, before.centre);
    for (const key of ['x', 'y', 'width', 'height'] as const) assert.ok(close(after.view[key], before.view[key]));
    assert.equal(after.tilePx, before.tilePx);
    assert.ok(close(after.zoom, before.zoom / 1.5));
  });
  it('a full-view field always shows the whole world, centred', () => {
    const cam = camera(800, 800, false, 2);
    const v = cam.update({ x: 100, y: 1400 }, 16);
    assert.equal(v.mode, 'full');
    assert.ok(close(v.zoom, (800 * 2) / 1536));
    assert.deepEqual(v.centre, { x: 768, y: 768 });
    assert.ok(close(v.view.width, 1536) && close(v.view.height, 1536));
  });

  it('a phone field zooms to its tile size and keeps a walking beaver well inside the view', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 8 }), fc.integer({ min: 5, max: 60 })), { minLength: 1, maxLength: 30 }), fc.constantFrom(8, 16, 33), (legs, frameMs) => {
        const cam = camera(366, 548, false, 3);
        const choice = chooseView(366, 548);
        let p = { x: 768, y: 768 };
        cam.update(p, 0);
        for (const [dir, frames] of legs) {
          const a = (dir / 8) * Math.PI * 2;
          const speed = dir === 8 ? 0 : 240; // world px per s, the beaver's top speed
          for (let i = 0; i < frames; i += 1) {
            p = { x: Math.min(1500, Math.max(36, p.x + (Math.cos(a) * speed * frameMs) / 1000)), y: Math.min(1500, Math.max(36, p.y + (Math.sin(a) * speed * frameMs) / 1000)) };
            const v = cam.update(p, frameMs);
            assert.equal(v.mode, 'follow');
            assert.ok(close(v.tilePx, choice.tilePx));
            assert.ok(close(v.zoom, (choice.tilePx * 3) / TILE));
            assert.ok(v.view.x >= -1e-6 && v.view.y >= -1e-6 && v.view.x + v.view.width <= 1536 + 1e-6 && v.view.y + v.view.height <= 1536 + 1e-6, 'inside the world');
            // The beaver stays at least ~1.5 tiles inside every edge (or the camera is at the world edge,
            // which it approaches without ever overshooting) and always on screen.
            const margin = 90;
            const edge = 3;
            assert.ok(p.x >= v.view.x + margin || v.view.x <= edge, 'west');
            assert.ok(p.x <= v.view.x + v.view.width - margin || v.view.x + v.view.width >= 1536 - edge, 'east');
            assert.ok(p.y >= v.view.y + margin || v.view.y <= edge, 'north');
            assert.ok(p.y <= v.view.y + v.view.height - margin || v.view.y + v.view.height >= 1536 - edge, 'south');
            assert.ok(inRect(p, v.view, 30), 'on screen');
          }
        }
      }),
      { numRuns: 60 }
    );
  });

  it('leads a beaver walking east and settles back on it when it stops', () => {
    const cam = camera(366, 548);
    let x = 400;
    cam.update({ x, y: 768 }, 0);
    let v = cam.state;
    for (let i = 0; i < 90; i += 1) {
      x += 4; // 240 px/s at 60 fps
      v = cam.update({ x, y: 768 }, 1000 / 60);
    }
    assert.ok(v.centre.x > x + 20, `the view leads the beaver (${(v.centre.x - x).toFixed(0)} px ahead)`);
    for (let i = 0; i < 240; i += 1) v = cam.update({ x, y: 768 }, 1000 / 60);
    assert.ok(Math.abs(v.centre.x - x) < 2, 'settles on a stopped beaver');
  });

  it('ends up in the same place at 30, 60 and 120 frames a second', () => {
    const ends = [30, 60, 120].map((fps) => {
      const cam = camera(366, 548);
      cam.update({ x: 300, y: 300 }, 0);
      const dt = 1000 / fps;
      let v = cam.state;
      for (let t = 0; t < 2000; t += dt) v = cam.update({ x: 300 + (240 * t) / 1000, y: 300 + (120 * t) / 1000 }, dt);
      return v.centre;
    });
    for (const end of ends.slice(1)) {
      assert.ok(Math.abs(end.x - ends[0]!.x) < 6 && Math.abs(end.y - ends[0]!.y) < 6, `${JSON.stringify(end)} vs ${JSON.stringify(ends[0])}`);
    }
  });

  it('reduced motion locks onto the beaver with no look-ahead and no intro', () => {
    const cam = camera(366, 548, true);
    let v = cam.update({ x: 700, y: 800 }, 0, 0);
    assert.equal(v.tilePx, chooseView(366, 548).tilePx, 'no overview zoom');
    for (let i = 0; i < 30; i += 1) v = cam.update({ x: 700 + i * 4, y: 800 }, 16, 0);
    assert.ok(close(v.centre.x, 700 + 29 * 4) && close(v.centre.y, 800), 'centred exactly on the beaver');
  });

  it('a resize re-centres at once instead of panning', () => {
    const cam = camera(366, 548);
    cam.update({ x: 300, y: 300 }, 0);
    // No time passes, so the camera has not moved toward the new point yet (and has no velocity).
    const lagging = cam.update({ x: 1200, y: 1100 }, 0).centre;
    assert.ok(Math.abs(lagging.x - 1200) > 50, 'normally it eases');
    cam.resize(444, 316, 1);
    const v = cam.update({ x: 1200, y: 1100 }, 0);
    const want = clampCentre({ x: 1200, y: 1100 }, { width: v.view.width, height: v.view.height }, WORLD);
    assert.ok(Math.abs(v.centre.x - want.x) < 1 && Math.abs(v.centre.y - want.y) < 1);
  });

  it('the opening overview starts on the whole map and ends on the follow view', () => {
    const cam = camera(366, 548);
    const overview = cam.update({ x: 400, y: 900 }, 0, 0);
    assert.ok(close(overview.view.width, 1536), 'the whole world fits the short side');
    assert.ok(close(overview.centre.x, 768) && close(overview.centre.y, 768));
    const mid = cam.update({ x: 400, y: 900 }, 16, 0.5);
    assert.ok(mid.zoom > overview.zoom);
    const done = cam.update({ x: 400, y: 900 }, 16, 1);
    assert.ok(close(done.tilePx, chooseView(366, 548).tilePx));
    assert.ok(done.zoom > mid.zoom);
  });
});
