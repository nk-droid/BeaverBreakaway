import assert from 'node:assert/strict';
import { it } from 'node:test';
import fc from 'fast-check';
import { MAX_RENDER_PIXELS, MAX_RENDER_RATIO, renderSize } from '../../src/client/game/viewport.ts';

it('bounds rendering cost on high-DPI phones and 4K desktops while preserving map aspect', () => {
  fc.assert(fc.property(
    fc.integer({ min: 64, max: 4096 }), fc.integer({ min: 64, max: 4096 }),
    fc.double({ min: 1, max: 4, noNaN: true }), (w, h, dpr) => {
      const pixels = renderSize(w, h, dpr);
      assert.ok(pixels.width * pixels.height <= MAX_RENDER_PIXELS);
      assert.ok(pixels.ratio <= MAX_RENDER_RATIO && pixels.ratio <= dpr);
      assert.ok(Math.abs(pixels.width / pixels.ratio - w) < 1 / pixels.ratio);
      assert.ok(Math.abs(pixels.height / pixels.ratio - h) < 1 / pixels.ratio);
      assert.deepEqual(renderSize(w, h, dpr), pixels, 'stable fractional sizing does not cause resize loops');
    }
  ));
});
