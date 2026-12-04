/**
 * The mini-map's pure parts (D-039): its size in every layout, the compass
 * words and the accessible name. The canvas itself is checked in the
 * browser (client-camera.test.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { compassWord, describeMiniMap, miniMapSize } from '../../src/client/game/minimap.ts';

describe('mini-map size', () => {
  it('is legible on phones and never more than a third of the short side collapsed', () => {
    for (const [w, h, want] of [
      [366, 548, 110],
      [444, 316, 95],
      [336, 468, 101],
      [576, 664, 150],
    ] as const) {
      assert.equal(miniMapSize(w, h), want, `${w}x${h}`);
    }
  });

  it('the larger view is bigger but always leaves the field a margin', () => {
    fc.assert(
      fc.property(fc.integer({ min: 120, max: 1600 }), fc.integer({ min: 120, max: 1600 }), (w, h) => {
        const small = miniMapSize(w, h);
        const big = miniMapSize(w, h, true);
        assert.ok(small >= 48 && big >= small);
        assert.ok(big <= Math.min(w, h) - 16);
        assert.ok(small <= Math.max(92, Math.min(w, h) * 0.3) + 1);
      })
    );
  });
});

describe('mini-map words', () => {
  it('names the eight compass directions with y growing south', () => {
    assert.equal(compassWord(1, 0), 'east');
    assert.equal(compassWord(1, 1), 'south-east');
    assert.equal(compassWord(0, 1), 'south');
    assert.equal(compassWord(-1, 1), 'south-west');
    assert.equal(compassWord(-1, 0), 'west');
    assert.equal(compassWord(-1, -1), 'north-west');
    assert.equal(compassWord(0, -1), 'north');
    assert.equal(compassWord(1, -1), 'north-east');
    assert.equal(compassWord(10, 3), 'east', 'nearest of the eight');
  });

  it('says how many logs are left, the way home and the bridges still to build', () => {
    assert.equal(describeMiniMap({ logs: 14, home: 'south-west', closedBridges: [3], beavers: 1 }), 'Map: 14 logs left, home to the south-west, a bridge to build for 3 logs');
    assert.equal(describeMiniMap({ logs: 1, home: 'here', closedBridges: [], beavers: 1 }), 'Map: 1 log left, you are home');
    assert.equal(describeMiniMap({ logs: 0, home: null, closedBridges: [2, 4], beavers: 3 }), 'Map: 0 logs left, 2 bridges to build, 3 beavers');
  });
});
