/**
 * Live-match slot looks (art lane): eight slots that differ in colour, hat
 * and marker shape; colours that stay apart for the three common kinds of
 * colour blindness; marker inks and outlines that read on every ground;
 * and a "me" ring whose breathing stops under reduced motion.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PALETTE } from '../../src/client/game/art/core.ts';
import { describeSlot, LIVE_SLOTS, meRingPulse, slotLook, slotMarker, tonesOf } from '../../src/client/game/art/rivals.ts';
import { LIVE_RULES } from '../../src/shared/contracts/live.ts';

const hex = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
const linear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = (h: string): number => {
  const [r, g, b] = hex(h).map(linear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

/** Machado et al. (2009) full-severity simulations, applied in linear RGB. */
const CVD: Record<string, number[][]> = {
  normal: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

const lab = (rgb: number[]): [number, number, number] => {
  const [r, g, b] = rgb as [number, number, number];
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
};

const seen = (h: string, matrix: number[][]): [number, number, number] => {
  const c = hex(h).map(linear);
  return lab(matrix.map((row) => Math.min(1, Math.max(0, row[0]! * c[0]! + row[1]! * c[1]! + row[2]! * c[2]!))));
};

const slots = Array.from({ length: LIVE_SLOTS }, (_, s) => slotLook(s));

describe('live slot looks', () => {
  it('give every slot of a full match its own colour, hat and marker shape', () => {
    assert.equal(LIVE_SLOTS, LIVE_RULES.maxPlayers);
    for (const key of ['color', 'colorName', 'hat', 'hatName', 'marker'] as const) assert.equal(new Set(slots.map((l) => l[key])).size, LIVE_SLOTS, `distinct ${key}`);
    assert.deepEqual(
      slots.map((l) => l.slot),
      [0, 1, 2, 3, 4, 5, 6, 7]
    );
    assert.equal(slotLook(8).slot, 0, 'slots wrap rather than throw');
    assert.equal(slotLook(-1).slot, 7);
    assert.equal(describeSlot(0), 'orange hard hat, circle');
    assert.equal(describeSlot(7), 'white chef hat, down triangle');
  });

  it('keep the colours apart under protanopia, deuteranopia and tritanopia (CIE76 at least 15)', () => {
    for (const [name, matrix] of Object.entries(CVD)) {
      let min = Infinity;
      let pair = '';
      for (let i = 0; i < slots.length; i += 1) {
        for (let j = i + 1; j < slots.length; j += 1) {
          const a = seen(slots[i]!.color, matrix);
          const b = seen(slots[j]!.color, matrix);
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (d < min) [min, pair] = [d, `${slots[i]!.colorName} / ${slots[j]!.colorName}`];
        }
      }
      assert.ok(min >= 15, `${name}: closest pair ${pair} at ${min.toFixed(1)}`);
    }
  });

  it('pair each colour with an ink that reads on it, and outline markers so they read on every ground', () => {
    for (const look of slots) {
      // Inks mark shapes and outlines, so the non-text contrast bar (WCAG 1.4.11, 3:1) applies; take the better ink.
      const other = look.ink === '#2b1a0e' ? '#fff6e3' : '#2b1a0e';
      assert.ok(contrast(look.ink, look.color) >= 3, `${look.colorName}: ink contrast ${contrast(look.ink, look.color).toFixed(2)}`);
      assert.ok(contrast(look.ink, look.color) >= contrast(other, look.color), `${look.colorName}: the better of the two inks`);
    }
    const grounds = [PALETTE.grass, PALETTE.grassDark, PALETTE.grassDeep, PALETTE.grassLight, PALETTE.grassSun, PALETTE.waterShallow, PALETTE.waterMid, PALETTE.waterDeep, PALETTE.path, PALETTE.bank, PALETTE.treeDark];
    for (let slot = 0; slot < LIVE_SLOTS; slot += 1) {
      const m = slotMarker(slot);
      assert.equal(m.shape, slots[slot]!.marker);
      assert.equal(m.color, slots[slot]!.color);
      // The marker is ringed in ink inside a light halo: one of the two always stands off the ground.
      for (const g of grounds) assert.ok(Math.max(contrast(m.outline, g), contrast('#fffaeb', g)) >= 3, `slot ${slot} on ${g}`);
    }
  });

  it('shades each colour into lit, base and shaded tones', () => {
    for (const look of slots) {
      const t = tonesOf(look.color);
      assert.equal(t.base, look.color);
      for (const tone of [t.light, t.dark]) assert.match(tone, /^#[0-9a-f]{6}$/);
      assert.ok(luminance(t.light) > luminance(t.base) && luminance(t.base) > luminance(t.dark), look.colorName);
    }
  });

  it('breathes the me ring, and holds it still under reduced motion', () => {
    const full = Array.from({ length: 50 }, (_, i) => meRingPulse(i * 60, false));
    assert.ok(Math.max(...full) > 1.04 && Math.min(...full) < 0.96 && full.every((s) => s >= 0.94 && s <= 1.06));
    assert.ok(Array.from({ length: 50 }, (_, i) => meRingPulse(i * 60, true)).every((s) => s === 1));
  });
});
