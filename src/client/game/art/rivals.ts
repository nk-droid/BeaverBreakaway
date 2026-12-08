import { BEAVER, BEAVER_POSES, beaverFrame, paintBeaverAtlas, type Atlas } from './beaver.ts';
import { canvas, ellipse, P, shadedEllipse, softShadow, type Tones } from './core.ts';
import { projectEllipsoid, projectPoint, TILT, viewAngle, VIEWS, walkPose, type Vec3 } from './geometry.ts';

/**
 * Live matches (D-037): up to eight beavers on one map. Each slot has a
 * look that tells it apart without colour alone (GAMEPLAY "labels in
 * addition to color"): a colour from the Okabe-Ito colour-blind-safe set
 * (white instead of black, which would vanish into the outlines), a hat of
 * its own shape, and a marker shape for the mini-map. Everywhere else a
 * player is their name, never the shape (D-044). The hat rides on the same beaver frames as `paintBeaverAtlas`
 * (same canvas, frame names, origin and scale), so a slot's atlas swaps in
 * for the solo one. My own beaver adds a ground ring.
 *
 * Presentation only: nothing here reads or changes the engine.
 */

export const LIVE_SLOTS = 8;

export type HatKind = 'hardhat' | 'beanie' | 'cap' | 'sunhat' | 'tophat' | 'bandana' | 'party' | 'toque';
export type MarkerShape = 'circle' | 'square' | 'triangle' | 'diamond' | 'star' | 'plus' | 'heart' | 'triangleDown';

export type SlotLook = {
  slot: number;
  /** The slot's colour, and its name for labels and tests. */
  color: string;
  colorName: string;
  /** Ink that reads on top of `color` (the better of dark and cream; at least 3:1, the non-text contrast bar). */
  ink: string;
  hat: HatKind;
  /** Plain words for the hat, for an accessible label ("orange hard hat"). */
  hatName: string;
  marker: MarkerShape;
};

const LOOKS: readonly Omit<SlotLook, 'slot'>[] = [
  { color: '#E69F00', colorName: 'orange', ink: '#2b1a0e', hat: 'hardhat', hatName: 'hard hat', marker: 'circle' },
  { color: '#56B4E9', colorName: 'sky blue', ink: '#2b1a0e', hat: 'beanie', hatName: 'bobble hat', marker: 'square' },
  { color: '#009E73', colorName: 'green', ink: '#2b1a0e', hat: 'cap', hatName: 'cap', marker: 'triangle' },
  { color: '#F0E442', colorName: 'yellow', ink: '#2b1a0e', hat: 'sunhat', hatName: 'straw hat', marker: 'diamond' },
  { color: '#0072B2', colorName: 'blue', ink: '#fff6e3', hat: 'tophat', hatName: 'top hat', marker: 'star' },
  { color: '#D55E00', colorName: 'red', ink: '#2b1a0e', hat: 'bandana', hatName: 'spotted bandana', marker: 'plus' },
  { color: '#CC79A7', colorName: 'pink', ink: '#2b1a0e', hat: 'party', hatName: 'party hat', marker: 'heart' },
  { color: '#F4F1E8', colorName: 'white', ink: '#2b1a0e', hat: 'toque', hatName: 'chef hat', marker: 'triangleDown' },
];

const slotIndex = (slot: number): number => ((Math.trunc(slot) % LIVE_SLOTS) + LIVE_SLOTS) % LIVE_SLOTS;

/** Slot `slot`'s look (slots past 7 wrap, so a bad index never throws). */
export const slotLook = (slot: number): SlotLook => ({ slot: slotIndex(slot), ...LOOKS[slotIndex(slot)]! });

/** What the camera lane's mini-map needs per slot: the fill, the ink for its outline and the shape. */
export const slotMarker = (slot: number): { slot: number; color: string; ink: string; outline: string; shape: MarkerShape } => {
  const look = slotLook(slot);
  return { slot: look.slot, color: look.color, ink: look.ink, outline: P.ink, shape: look.marker };
};

/** "orange hard hat, circle": a slot described in words (accessible names, legends). */
export const describeSlot = (slot: number): string => {
  const look = slotLook(slot);
  return `${look.colorName} ${look.hatName}, ${look.marker === 'triangleDown' ? 'down triangle' : look.marker}`;
};

// ------------------------------------------------------------------ colour helpers

const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
/** `hex` moved toward `to` by k (0..1), as #rrggbb (so it can be mixed again). */
const mix = (hex: string, to: [number, number, number], k: number): string => {
  const c = rgb(hex);
  return `#${c.map((v, i) => Math.round(v + (to[i]! - v) * k).toString(16).padStart(2, '0')).join('')}`;
};

/** Lit, base and shaded tones of a colour, as the rest of the art shades its volumes. */
export const tonesOf = (hex: string): Tones => ({ light: mix(hex, [255, 250, 235], 0.42), base: hex, dark: mix(hex, [30, 18, 10], 0.5) });

// ------------------------------------------------------------------ shapes

/** Fills (and outlines) a marker shape of radius `r` at (x, y); used by the mini-map markers. */
export const drawShape = (ctx: CanvasRenderingContext2D, shape: MarkerShape, x: number, y: number, r: number): void => {
  ctx.beginPath();
  const poly = (points: [number, number][]): void => {
    points.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(x + px * r, y + py * r) : ctx.lineTo(x + px * r, y + py * r)));
    ctx.closePath();
  };
  switch (shape) {
    case 'circle':
      ctx.arc(x, y, r * 0.92, 0, Math.PI * 2);
      break;
    case 'square':
      poly([
        [-0.8, -0.8],
        [0.8, -0.8],
        [0.8, 0.8],
        [-0.8, 0.8],
      ]);
      break;
    case 'triangle':
      poly([
        [0, -1.05],
        [1, 0.78],
        [-1, 0.78],
      ]);
      break;
    case 'triangleDown':
      poly([
        [-1, -0.78],
        [1, -0.78],
        [0, 1.05],
      ]);
      break;
    case 'diamond':
      poly([
        [0, -1.08],
        [0.86, 0],
        [0, 1.08],
        [-0.86, 0],
      ]);
      break;
    case 'star': {
      const pts: [number, number][] = [];
      for (let i = 0; i < 10; i += 1) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const k = i % 2 === 0 ? 1.1 : 0.48;
        pts.push([Math.cos(a) * k, Math.sin(a) * k + 0.08]);
      }
      poly(pts);
      break;
    }
    case 'plus': {
      const a = 0.36;
      poly([
        [-a, -1],
        [a, -1],
        [a, -a],
        [1, -a],
        [1, a],
        [a, a],
        [a, 1],
        [-a, 1],
        [-a, a],
        [-1, a],
        [-1, -a],
        [-a, -a],
      ]);
      break;
    }
    case 'heart':
      ctx.moveTo(x, y + r * 0.95);
      ctx.bezierCurveTo(x - r * 1.35, y + r * 0.05, x - r * 0.75, y - r * 1.05, x, y - r * 0.42);
      ctx.bezierCurveTo(x + r * 0.75, y - r * 1.05, x + r * 1.35, y + r * 0.05, x, y + r * 0.95);
      ctx.closePath();
      break;
  }
};

/**
 * A mini-map marker drawn into the caller's canvas: the slot's shape in its
 * colour with a dark outline and a light halo, so it reads on grass, water
 * and forest alike. `me` adds a white ring around it; a deleted player is
 * drawn hollow. `r` is the marker radius in the caller's pixels.
 */
export const drawMarker = (ctx: CanvasRenderingContext2D, slot: number, x: number, y: number, r: number, options: { me?: boolean; deleted?: boolean } = {}): void => {
  const look = slotLook(slot);
  ctx.save();
  ctx.lineJoin = 'round';
  if (options.me) {
    ctx.beginPath();
    ctx.arc(x, y, r * 1.75, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1.5, r * 0.42);
    ctx.strokeStyle = P.ink;
    ctx.stroke();
    ctx.lineWidth = Math.max(1, r * 0.26);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
  drawShape(ctx, look.marker, x, y, r);
  ctx.lineWidth = Math.max(2, r * 0.62);
  ctx.strokeStyle = 'rgba(255, 250, 235, 0.95)';
  ctx.stroke();
  ctx.lineWidth = Math.max(1, r * 0.3);
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  if (options.deleted) {
    drawShape(ctx, look.marker, x, y, r * 0.55);
    ctx.fillStyle = 'rgba(255, 250, 235, 0.95)';
    ctx.fill();
  } else {
    drawShape(ctx, look.marker, x, y, r);
    ctx.fillStyle = look.color;
    ctx.fill();
  }
  ctx.restore();
};

/** A marker on its own canvas, `size` CSS px square at `dpr` (centred). */
export const paintMarker = (slot: number, size: number, dpr = 1, options: { me?: boolean; deleted?: boolean } = {}): HTMLCanvasElement => {
  const px = Math.max(1, Math.round(size * dpr));
  const [c, ctx] = canvas(px, px);
  drawMarker(ctx, slot, px / 2, px / 2, (px / 2) * (options.me ? 0.5 : 0.7), options);
  return c;
};

// ------------------------------------------------------------------ hats

/**
 * Where the head is for each pose, in the beaver's local frame. These mirror
 * `parts()` in beaver.ts (head centre, forward and up), which keeps them
 * private: change both together.
 */
const headOf = (pose: number): Vec3 => {
  const bob = pose < 4 ? walkPose(pose).bob : pose === 4 ? 0.35 : 0.2;
  const build = pose === 5 ? 1 : pose === 6 ? 2 : 0;
  const headZ = 13.8 + bob * 0.7 + (build === 1 ? 9 : build === 2 ? 1 : 0);
  const headF = 15 + (build === 1 ? -3 : build === 2 ? 2 : 0);
  return [headF, 0, headZ];
};

type HatPart =
  | {
      kind: 'blob';
      c: Vec3;
      r: Vec3;
      tones: Tones;
      outline?: boolean;
      detail?: (ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, rotation: number) => void;
    }
  /** A vertical cylinder (radius in the ground plane) or cone (`top` 0) from z0 to z1. */
  | { kind: 'column'; c: Vec3; radius: number; top: number; height: number; tones: Tones; bands?: { at: number; height: number; color: string }[] };

const OUTLINE = 2.7;
const CREAM: Tones = { light: '#ffffff', base: '#fff6e3', dark: '#d9c9a8' };

/** Head-local hat parts (centred on the head, which has radii 9 x 8.8 x 8.2). */
const hatParts = (look: SlotLook): HatPart[] => {
  const t = tonesOf(look.color);
  switch (look.hat) {
    case 'hardhat':
      return [
        { kind: 'blob', c: [3.6, 0, 4.3], r: [7.4, 8.6, 1], tones: t },
        { kind: 'blob', c: [-0.6, 0, 6.2], r: [7.8, 8.4, 4.8], tones: t },
        { kind: 'blob', c: [-0.6, 0, 10.4], r: [6.8, 1.6, 1.1], tones: tonesOf(mix(look.color, [255, 250, 235], 0.35)), outline: false },
      ];
    case 'beanie':
      return [
        { kind: 'blob', c: [-1, 0, 6.2], r: [7.9, 8.7, 5.2], tones: t },
        { kind: 'blob', c: [-0.6, 0, 3.7], r: [8.6, 9.3, 1.9], tones: tonesOf(mix(look.color, [30, 18, 10], 0.25)) },
        { kind: 'blob', c: [-1.6, 0, 12.6], r: [3.3, 3.3, 3.1], tones: CREAM },
      ];
    case 'cap':
      return [
        // A flat visor reaching forward past the brow.
        { kind: 'blob', c: [9.6, 0, 4.4], r: [5.4, 6.4, 0.6], tones: tonesOf(mix(look.color, [255, 250, 235], 0.15)) },
        { kind: 'blob', c: [-1, 0, 6.1], r: [7.5, 8.3, 4.2], tones: t },
        { kind: 'blob', c: [-1, 0, 10.4], r: [1.4, 1.4, 1], tones: CREAM, outline: false },
      ];
    case 'sunhat':
      return [
        { kind: 'blob', c: [-0.6, 0, 4.4], r: [12.8, 12.8, 0.9], tones: t },
        { kind: 'column', c: [-0.6, 0, 4.6], radius: 6.4, top: 5.8, height: 5.2, tones: t, bands: [{ at: 0, height: 1.8, color: P.woodDark }] },
      ];
    case 'tophat':
      return [
        { kind: 'blob', c: [-0.6, 0, 4.8], r: [10, 10, 0.9], tones: t },
        { kind: 'column', c: [-0.6, 0, 4.9], radius: 6, top: 6, height: 11.5, tones: t, bands: [{ at: 0.5, height: 2.4, color: '#fff6e3' }] },
      ];
    case 'bandana':
      return [
        { kind: 'blob', c: [-11.2, -2.4, 3.2], r: [4.2, 1.8, 1.1], tones: t },
        { kind: 'blob', c: [-11.2, 2.4, 3.2], r: [4.2, 1.8, 1.1], tones: t },
        { kind: 'blob', c: [-8.4, 0, 5.4], r: [2.6, 2.6, 2.4], tones: t },
        {
          kind: 'blob',
          c: [-0.8, 0, 5.4],
          r: [8.7, 9.3, 4.4],
          tones: t,
          // White spots: the pattern cue.
          detail: (ctx, x, y, rx, ry) => {
            for (const [dx, dy] of [
              [-0.45, -0.2],
              [0.1, -0.45],
              [0.45, 0.05],
              [-0.1, 0.3],
            ] as const)
              ellipse(ctx, x + dx * rx, y + dy * ry, Math.max(0.9, rx * 0.13), Math.max(0.8, ry * 0.15), 'rgba(255, 250, 235, 0.95)');
          },
        },
      ];
    case 'party':
      return [
        {
          kind: 'column',
          c: [-0.6, 0, 5],
          radius: 6.2,
          top: 0,
          height: 15,
          tones: t,
          bands: [
            { at: 0.25, height: 1.6, color: '#fff6e3' },
            { at: 0.55, height: 1.4, color: '#fff6e3' },
          ],
        },
        { kind: 'blob', c: [-0.6, 0, 21], r: [2.6, 2.6, 2.4], tones: CREAM },
      ];
    case 'toque':
      return [
        { kind: 'column', c: [-0.6, 0, 4.6], radius: 6.2, top: 6.4, height: 3.6, tones: t },
        { kind: 'blob', c: [-0.6, -3.4, 11.4], r: [4.8, 4.6, 4.2], tones: t },
        { kind: 'blob', c: [-0.6, 3.4, 11.4], r: [4.8, 4.6, 4.2], tones: t },
        { kind: 'blob', c: [-0.6, 0, 13.2], r: [5.2, 5, 4.4], tones: t },
      ];
  }
};

/** Paints one slot's hat around local `origin` (`[0,0,0]` for hat-only cells, `headOf(pose)` for full beaver frames). */
const paintHatAt = (ctx: CanvasRenderingContext2D, look: SlotLook, heading: number, origin: Vec3): void => {
  const at = (c: Vec3): Vec3 => [origin[0] + c[0], origin[1] + c[1], origin[2] + c[2]];
  type Drawn = { depth: number; outline: () => void; fill: () => void };
  const drawn: Drawn[] = [];
  for (const part of hatParts(look)) {
    if (part.kind === 'blob') {
      const e = projectEllipsoid(at(part.c), part.r, heading);
      drawn.push({
        depth: e.depth,
        outline: () => {
          if (part.outline === false) return;
          ctx.beginPath();
          ctx.ellipse(e.x, e.y, e.rx, e.ry, e.rotation, 0, Math.PI * 2);
          ctx.stroke();
        },
        fill: () => {
          shadedEllipse(ctx, e.x, e.y, e.rx, e.ry, e.rotation, part.tones);
          part.detail?.(ctx, e.x, e.y, e.rx, e.ry, e.rotation);
        },
      });
    } else {
      // Vertical axis: the ground circle projects to an ellipse (r, r * TILT.ground) and up is straight up on screen.
      const base = projectPoint(at(part.c), heading);
      const ry = TILT.ground;
      const h = part.height * TILT.height;
      const rTop = part.top > 0 ? part.top : 0;
      const silhouette = (): void => {
        ctx.beginPath();
        ctx.ellipse(base.x, base.y, part.radius, part.radius * ry, 0, 0, Math.PI);
        if (rTop > 0) ctx.ellipse(base.x, base.y - h, rTop, rTop * ry, 0, Math.PI, Math.PI * 2);
        else ctx.lineTo(base.x, base.y - h);
        ctx.closePath();
      };
      drawn.push({
        depth: base.depth + 0.5,
        outline: () => {
          silhouette();
          ctx.stroke();
          if (rTop > 0) {
            ctx.beginPath();
            ctx.ellipse(base.x, base.y - h, rTop, rTop * ry, 0, 0, Math.PI * 2);
            ctx.stroke();
          }
        },
        fill: () => {
          silhouette();
          const g = ctx.createLinearGradient(base.x - part.radius, 0, base.x + part.radius, 0);
          g.addColorStop(0, part.tones.light);
          g.addColorStop(0.45, part.tones.base);
          g.addColorStop(1, part.tones.dark);
          ctx.fillStyle = g;
          ctx.fill();
          for (const band of part.bands ?? []) {
            ctx.save();
            silhouette();
            ctx.clip();
            const y0 = base.y - h * band.at;
            ctx.fillStyle = band.color;
            ctx.fillRect(base.x - part.radius - 1, y0 - band.height * TILT.height, part.radius * 2 + 2, band.height * TILT.height);
            ctx.restore();
          }
          if (rTop > 0) shadedEllipse(ctx, base.x, base.y - h, rTop, rTop * ry, 0, part.tones);
        },
      });
    }
  }
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.strokeStyle = P.ink;
  ctx.lineWidth = OUTLINE;
  for (const d of drawn) d.outline();
  drawn.sort((a, b) => a.depth - b.depth);
  for (const d of drawn) d.fill();
  ctx.restore();
};

/** Paints one slot's hat over a frame already holding the beaver (origin at the beaver's ground point). */
const paintHat = (ctx: CanvasRenderingContext2D, look: SlotLook, heading: number, pose: number): void => {
  paintHatAt(ctx, look, heading, headOf(pose));
};

/** Tight head-centred hat frame bounds (design units at resolution 1). */
export const HAT_CELL = { w: 40, h: 38, ox: 20, oy: 24 } as const;

export const hatFrame = (slot: number, view: number): string => `h${slotIndex(slot)}-${view}`;

const HAT_OFFSETS: readonly { x: number; y: number }[] = Array.from({ length: VIEWS * BEAVER_POSES }, (_, idx) => {
  const view = Math.floor(idx / BEAVER_POSES);
  const pose = idx % BEAVER_POSES;
  const p = projectPoint(headOf(pose), viewAngle(view));
  return { x: p.x, y: p.y };
});

/** Design-unit offset from a beaver's ground origin to its head centre for `view` and `pose`. */
export const hatOffset = (view: number, pose: number): { x: number; y: number } =>
  HAT_OFFSETS[view * BEAVER_POSES + pose] ?? { x: 0, y: 0 };

let baseAtlas: Atlas | null = null;
const atlases = new Map<string, Atlas>();
const hatAtlases = new Map<string, Atlas>();

/**
 * Compact shared hat atlas for the seated slots (`VIEWS` columns × `slots.length` rows).
 * Since hat geometry only translates per walk/build pose, each slot needs 8 views instead
 * of 56 frames — cutting live character texture memory by ~90% and batching all hats on
 * a single GPU texture.
 */
export const paintHatAtlas = (slots: readonly number[], resolution: number = BEAVER.res): Atlas => {
  const unique = [...new Set(slots.map((s) => slotIndex(s)))].sort((a, b) => a - b);
  const cacheKey = `${unique.join(',')}:${resolution}`;
  const hit = hatAtlases.get(cacheKey);
  if (hit) return hit;
  const start = performance.now();
  const fw = HAT_CELL.w * resolution;
  const fh = HAT_CELL.h * resolution;
  const [c, ctx] = canvas(Math.max(1, fw * VIEWS), Math.max(1, fh * unique.length));
  const frames: Atlas['frames'] = [];
  unique.forEach((slot, row) => {
    const look = slotLook(slot);
    for (let view = 0; view < VIEWS; view += 1) {
      ctx.save();
      ctx.translate(view * fw, row * fh);
      ctx.beginPath();
      ctx.rect(0, 0, fw, fh);
      ctx.clip();
      ctx.scale(resolution, resolution);
      ctx.translate(HAT_CELL.ox, HAT_CELL.oy);
      paintHatAt(ctx, look, viewAngle(view), [0, 0, 0]);
      ctx.restore();
      frames.push({ name: hatFrame(slot, view), x: view * fw, y: row * fh, w: fw, h: fh });
    }
  });
  const atlas = { canvas: c, resolution, frames };
  hatAtlases.set(cacheKey, atlas);
  performance.measure?.('bb-hat-atlas', { start, detail: { slots: unique.length } });
  return atlas;
};

/** Async counterpart that yields after each slot during lobby pre-painting. */
export const paintHatAtlasAsync = async (slots: readonly number[], resolution: number, pause: () => Promise<void>): Promise<Atlas> => {
  const unique = [...new Set(slots.map((s) => slotIndex(s)))].sort((a, b) => a - b);
  const cacheKey = `${unique.join(',')}:${resolution}`;
  const hit = hatAtlases.get(cacheKey);
  if (hit) return hit;
  const start = performance.now();
  const fw = HAT_CELL.w * resolution;
  const fh = HAT_CELL.h * resolution;
  const [c, ctx] = canvas(Math.max(1, fw * VIEWS), Math.max(1, fh * unique.length));
  const frames: Atlas['frames'] = [];
  for (let row = 0; row < unique.length; row += 1) {
    const slot = unique[row]!;
    const look = slotLook(slot);
    for (let view = 0; view < VIEWS; view += 1) {
      ctx.save();
      ctx.translate(view * fw, row * fh);
      ctx.beginPath();
      ctx.rect(0, 0, fw, fh);
      ctx.clip();
      ctx.scale(resolution, resolution);
      ctx.translate(HAT_CELL.ox, HAT_CELL.oy);
      paintHatAt(ctx, look, viewAngle(view), [0, 0, 0]);
      ctx.restore();
      frames.push({ name: hatFrame(slot, view), x: view * fw, y: row * fh, w: fw, h: fh });
    }
    await pause();
  }
  const atlas = { canvas: c, resolution, frames };
  hatAtlases.set(cacheKey, atlas);
  performance.measure?.('bb-hat-atlas', { start, detail: { slots: unique.length } });
  return atlas;
};

/** Forgets cached hat atlases (after a match), so their canvases can be freed. */
export const releaseHatAtlases = (): void => {
  hatAtlases.clear();
};

/**
 * Slot `slot`'s beaver atlas: the solo atlas with the slot's hat painted on
 * every facing and pose. Same canvas size, frame names (`beaverFrame`),
 * origin (BEAVER.ox, oy) and resolution (BEAVER.res) as `paintBeaverAtlas`,
 * so the scene registers it under another key and swaps it in. Pass the
 * scene's own solo atlas as `base` to avoid painting the beaver twice.
 * Cached per slot (about 5 MB of canvas each, so paint only seated slots).
 */
export const paintRivalAtlas = (slot: number, base?: Atlas): Atlas => {
  const look = slotLook(slot);
  const from = base ?? (baseAtlas ??= paintBeaverAtlas());
  const resolution = from.resolution;
  const cacheKey = `${look.slot}:${resolution}`;
  const cached = atlases.get(cacheKey);
  if (cached) return cached;
  const start = performance.now();
  const fw = BEAVER.w * resolution;
  const fh = BEAVER.h * resolution;
  const [c, ctx] = canvas(from.canvas.width, from.canvas.height);
  ctx.drawImage(from.canvas, 0, 0);
  const frames: Atlas['frames'] = [];
  for (let view = 0; view < VIEWS; view += 1) {
    for (let pose = 0; pose < BEAVER_POSES; pose += 1) {
      ctx.save();
      ctx.translate(view * fw, pose * fh);
      ctx.beginPath();
      ctx.rect(0, 0, fw, fh);
      ctx.clip();
      ctx.scale(resolution, resolution);
      ctx.translate(BEAVER.ox, BEAVER.oy);
      paintHat(ctx, look, viewAngle(view), pose);
      ctx.restore();
      frames.push({ name: beaverFrame(view, pose), x: view * fw, y: pose * fh, w: fw, h: fh });
    }
  }
  const atlas = { canvas: c, resolution, frames };
  atlases.set(cacheKey, atlas);
  performance.measure?.('bb-rival-atlas', { start, detail: { slot: look.slot } });
  return atlas;
};

/** Forgets painted slot atlases (after a match), so their canvases can be freed. */
export const releaseRivalAtlases = (): void => {
  atlases.clear();
};

// ------------------------------------------------------------------ me

/** The ring under my beaver: size in design units (world px at scale 1), texture at BEAVER.res. */
export const ME_RING = { res: 2, w: 124, h: 80, ox: 62, oy: 40, rx: 48, ry: 48 * TILT.ground } as const;

/**
 * A ground ring under my own beaver, so I find myself at a glance among
 * eight: a thick cream ring with a dark edge, the slot's colour as its inner
 * stripe and four ticks. Put it at the beaver's ground point, below the
 * beaver and its shadow. It is static; `meRingPulse` gives the scene an
 * optional breathing scale that reduced motion turns off.
 */
export const paintMeRing = (slot: number): HTMLCanvasElement => {
  const look = slotLook(slot);
  const start = performance.now();
  const [c, ctx] = canvas(ME_RING.w * ME_RING.res, ME_RING.h * ME_RING.res);
  ctx.scale(ME_RING.res, ME_RING.res);
  const { ox: x, oy: y, rx } = ME_RING;
  softShadow(ctx, x + 2, y + 2, rx + 2, ME_RING.ry + 2, 0.22);
  const ring = (r: number, width: number, color: string): void => {
    ctx.beginPath();
    ctx.ellipse(x, y, r, r * TILT.ground, 0, 0, Math.PI * 2);
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  };
  ring(rx, 14, P.ink);
  ring(rx, 9.5, '#fff6e3');
  ring(rx, 4.2, look.color);
  // Four ticks pointing in, like a target.
  ctx.lineCap = 'round';
  for (const a of [0, Math.PI / 2, Math.PI, (Math.PI * 3) / 2]) {
    const ox = Math.cos(a);
    const oy = Math.sin(a) * TILT.ground;
    ctx.beginPath();
    ctx.moveTo(x + ox * (rx + 8), y + oy * (rx + 8));
    ctx.lineTo(x + ox * (rx - 9), y + oy * (rx - 9));
    ctx.lineWidth = 8;
    ctx.strokeStyle = P.ink;
    ctx.stroke();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#fff6e3';
    ctx.stroke();
  }
  performance.measure?.('bb-me-ring', { start, detail: { slot: look.slot } });
  return c;
};

/** The ring's scale over time: a slow breath, or 1 under reduced motion. */
export const meRingPulse = (timeMs: number, reduced: boolean): number => (reduced ? 1 : 1 + 0.06 * Math.sin((timeMs / 1100) * Math.PI * 2));
