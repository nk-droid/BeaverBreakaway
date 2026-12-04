import { LIVE_RULES } from '../../../shared/contracts/live.ts';
import { canvas, ellipse, linear, P, roundRect, shadedEllipse, softShadow } from './core.ts';
import { TILT } from './geometry.ts';
import { drawShape, slotLook } from './rivals.ts';

/**
 * Live-match effects (D-037, D-040): the bump "bonk" (an impact star where
 * the boxes met, a puff of dust behind each beaver and a short recoil),
 * the scatter (each knocked-loose log arcs from the train to the tile where
 * the engine put it, landing on the tick it can be picked up), and the
 * badge for a bridge someone else is building (`TAKEN`). Every effect has
 * a reduced-motion variant: nothing flies, spins or shakes; it appears,
 * holds and fades. Presentation only; the engine has already decided.
 */

export type Point = { x: number; y: number };

const clamp01 = (t: number): number => Math.max(0, Math.min(1, t));

// ------------------------------------------------------------------ bonk

/** The bonk lasts this long; textures are BONK.res px per design unit, centred. */
export const BONK = { ms: 450, res: 2, star: 56, puff: 30 } as const;

/** An eight-point impact star: cream rays over a gold core, a dark outline and a white flash. */
export const paintBonkStar = (): HTMLCanvasElement => {
  const start = performance.now();
  const size = BONK.star;
  const [c, ctx] = canvas(size * BONK.res, size * BONK.res);
  ctx.scale(BONK.res, BONK.res);
  const x = size / 2;
  const y = size / 2;
  const star = (outer: number, inner: number, points: number, turn: number): void => {
    ctx.beginPath();
    for (let i = 0; i < points * 2; i += 1) {
      const a = turn + (i * Math.PI) / points;
      const r = i % 2 === 0 ? outer : inner;
      if (i === 0) ctx.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
      else ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
    }
    ctx.closePath();
  };
  ctx.lineJoin = 'round';
  star(25, 12, 8, -Math.PI / 2);
  ctx.lineWidth = 4;
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  ctx.fillStyle = '#fff6e3';
  ctx.fill();
  star(17, 8.5, 8, -Math.PI / 2 + Math.PI / 8);
  ctx.fillStyle = linear(ctx, x - 14, y - 14, x + 14, y + 14, [
    [0, '#ffe08a'],
    [1, '#e8902e'],
  ]);
  ctx.fill();
  ellipse(ctx, x - 2, y - 2, 5.5, 5, '#ffffff');
  performance.measure?.('bb-bonk-star', { start });
  return c;
};

/** A small dust puff (three soft lobes, lit from the upper left). */
export const paintBonkPuff = (): HTMLCanvasElement => {
  const size = BONK.puff;
  const [c, ctx] = canvas(size * BONK.res, size * BONK.res);
  ctx.scale(BONK.res, BONK.res);
  const tones = { light: '#fffaf0', base: '#eadcc0', dark: '#bfa98a' };
  for (const [dx, dy, r] of [
    [-5, 2, 7],
    [5, 3, 6.5],
    [0, -3, 8],
  ] as const)
    shadedEllipse(ctx, size / 2 + dx, size / 2 + dy, r, r * 0.9, 0, tones, 0.5);
  return c;
};

export type BonkFrame = {
  star: { scale: number; alpha: number; rotation: number };
  /** Puffs relative to the contact point, in world px, pushed out along the bump. */
  puffs: { dx: number; dy: number; scale: number; alpha: number }[];
  /** How far (world px) to nudge each beaver's sprite away from the contact: a along -axis, b along +axis. */
  recoil: number;
  done: boolean;
};

/**
 * The bonk at `elapsedMs` after the bump. `axis` points from beaver a to
 * beaver b (any length). Reduced motion: the star simply shows at full
 * size and fades, with no puffs and no recoil.
 */
export const bonkFrame = (elapsedMs: number, reduced: boolean, axis: Point = { x: 1, y: 0 }): BonkFrame => {
  const t = clamp01(elapsedMs / BONK.ms);
  const done = elapsedMs >= BONK.ms;
  const fade = t < 0.7 ? 1 : 1 - (t - 0.7) / 0.3;
  if (reduced) return { star: { scale: 1, alpha: done ? 0 : fade, rotation: 0 }, puffs: [], recoil: 0, done };
  const len = Math.hypot(axis.x, axis.y) || 1;
  const ax = axis.x / len;
  const ay = axis.y / len;
  // Pop: 0.4 -> 1.18 over the first quarter, settle to 1.
  const pop = t < 0.25 ? 0.4 + (1.18 - 0.4) * (t / 0.25) : 1.18 - 0.18 * Math.min(1, (t - 0.25) / 0.2);
  const out = 6 + 20 * Math.sqrt(t);
  const puffs = [-1, 1].map((side) => ({
    dx: side * ax * out,
    dy: side * ay * out,
    scale: 0.6 + 0.7 * t,
    alpha: done ? 0 : 0.85 * (1 - t),
  }));
  const recoil = t < 0.5 ? Math.sin((t / 0.5) * Math.PI) * 5 : 0;
  return { star: { scale: pop, alpha: done ? 0 : fade, rotation: t * 0.35 }, puffs, recoil, done };
};

// ------------------------------------------------------------------ scatter

/** A scattered log's flight lasts the pickup lock, so it lands on the first tick it can be collected. */
export const SCATTER_TICKS = LIVE_RULES.scatterLockTicks;

export type ScatterPoint = {
  /** Ground position (world px). */
  x: number;
  y: number;
  /** Height above the ground (world px) and its screen offset upward (height * TILT.height). */
  height: number;
  lift: number;
  /** Log rotation (radians, added to its resting angle). */
  angle: number;
  /** Shadow scale (smaller while the log is high). */
  shadow: number;
};

export type ScatterArc = {
  from: Point;
  to: Point;
  /** Highest point of the flight (world px above the ground). */
  apex: number;
  ticks: number;
  /** Total turn over the flight (radians). */
  spin: number;
  at(t: number): ScatterPoint;
  /** Screen points along the flight (ground y minus lift), for a trail or a test. */
  path(segments?: number): Point[];
};

/**
 * The flight of one scattered log from `from` (where it rode on the train)
 * to `to` (where the engine put it), both in world px: a parabola whose
 * apex grows with the distance, a half-and-a-bit turn in the direction of
 * travel, and a shadow that shrinks while it is high.
 */
export const scatterArc = (from: Point, to: Point, options: { apex?: number; spin?: number; ticks?: number } = {}): ScatterArc => {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const apex = options.apex ?? Math.max(18, Math.min(56, dist * 0.5));
  const spin = options.spin ?? (to.x >= from.x ? 1 : -1) * Math.PI * 1.25;
  const ticks = options.ticks ?? SCATTER_TICKS;
  const at = (t0: number): ScatterPoint => {
    const t = clamp01(t0);
    const height = 4 * apex * t * (1 - t);
    return {
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      height,
      lift: height * TILT.height,
      angle: spin * t,
      shadow: 1 - 0.45 * (height / Math.max(apex, 1)),
    };
  };
  const path = (segments = 12): Point[] =>
    Array.from({ length: segments + 1 }, (_, i) => {
      const p = at(i / segments);
      return { x: p.x, y: p.y - p.lift };
    });
  return { from, to, apex, ticks, spin, at, path };
};

/**
 * Where a scattered log is `elapsedTicks` after the scatter (fractional
 * ticks are fine). Reduced motion: no flight; it is already at its landing
 * point, fading in over the same lock so it still reads as "not yet".
 */
export const scatterFrame = (arc: ScatterArc, elapsedTicks: number, reduced: boolean): ScatterPoint & { alpha: number; landed: boolean } => {
  const t = clamp01(elapsedTicks / arc.ticks);
  const landed = elapsedTicks >= arc.ticks;
  if (reduced) return { x: arc.to.x, y: arc.to.y, height: 0, lift: 0, angle: arc.spin, shadow: 1, alpha: landed ? 1 : 0.35 + 0.5 * t, landed };
  return { ...arc.at(t), alpha: 1, landed };
};

// ------------------------------------------------------------------ taken

/** Same size and anchor as the cost badge (`paintBadge`): 68 x 72 texture px, coin centre at (33, 31). */
export const TAKEN_BADGE = { w: 68, h: 72, x: 33, y: 31 } as const;

/**
 * The badge over a bridge someone else is building (`TAKEN`): the cost
 * coin's face with a mallet on it and the builder's marker shape in their
 * colour, ringed by a dashed edge. Frame 0 has the mallet raised, frame 1
 * striking; `takenBadgeFrame` alternates them (reduced motion holds 0).
 */
export const paintTakenBadge = (builderSlot: number, frame: 0 | 1 = 0): HTMLCanvasElement => {
  const start = performance.now();
  const look = slotLook(builderSlot);
  const { x, y } = TAKEN_BADGE;
  const [c, ctx] = canvas(TAKEN_BADGE.w, TAKEN_BADGE.h);
  softShadow(ctx, x + 4, y + 10, 26, 24, 0.4);
  ellipse(ctx, x, y + 5, 27, 27, P.woodDeep);
  ellipse(ctx, x, y + 4, 24.5, 24.5, '#d9c49a');
  ctx.beginPath();
  ctx.arc(x, y, 25, 0, Math.PI * 2);
  ctx.fillStyle = P.woodDeep;
  ctx.fill();
  shadedEllipse(ctx, x, y, 23, 23, 0, { light: '#ffffff', base: P.cream, dark: '#e9d7b0' }, 0.45);
  // A dashed ring in the builder's colour: busy, not available.
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.lineWidth = 3;
  ctx.strokeStyle = look.color;
  ctx.beginPath();
  ctx.arc(x, y, 19.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  // The mallet, pivoting at the end of its handle (lower left).
  ctx.save();
  ctx.translate(x - 9, y + 11);
  ctx.rotate(frame === 0 ? -0.55 : 0.25);
  ctx.lineCap = 'round';
  ctx.strokeStyle = P.ink;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(13, -13);
  ctx.stroke();
  ctx.strokeStyle = '#e0b070';
  ctx.lineWidth = 2.6;
  ctx.stroke();
  ctx.translate(14, -14);
  ctx.rotate(Math.PI / 4);
  roundRect(ctx, -9, -5.5, 18, 11, 3.5);
  ctx.fillStyle = linear(ctx, 0, -5.5, 0, 5.5, [
    [0, '#ffe0a8'],
    [1, '#a8652e'],
  ]);
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  ctx.restore();
  // The builder's shape, so it reads without colour.
  ctx.lineJoin = 'round';
  drawShape(ctx, look.marker, x + 13, y + 13, 7);
  ctx.lineWidth = 3.4;
  ctx.strokeStyle = '#fff6e3';
  ctx.stroke();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  drawShape(ctx, look.marker, x + 13, y + 13, 7);
  ctx.fillStyle = look.color;
  ctx.fill();
  performance.measure?.('bb-taken-badge', { start, detail: { slot: look.slot, frame } });
  return c;
};

/** Which TAKEN frame to show and a small bob (world px): a steady tap, or still under reduced motion. */
export const takenBadgeFrame = (timeMs: number, reduced: boolean): { frame: 0 | 1; bob: number } => {
  if (reduced) return { frame: 0, bob: 0 };
  const beat = Math.floor(timeMs / 220) % 2;
  return { frame: beat === 0 ? 0 : 1, bob: beat === 0 ? 0 : 1.5 };
};
