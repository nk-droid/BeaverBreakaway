import { lightFocus } from './geometry.ts';

/**
 * Shared pieces of the procedural art: sizes, the palette, a seeded
 * generator and canvas helpers that shade shapes for the one warm light
 * from the upper left. Everything is painted once with the 2D canvas and
 * handed to Phaser as textures (nothing to download).
 */

/** Texture pixels per world tile. The camera scales the 24-tile world to the field. */
export const TILE_PX = 64;
export const WORLD_TILES = 24;
export const WORLD_PX = TILE_PX * WORLD_TILES;
/** World units (1,024 per tile) to texture pixels. */
export const unitsToPx = (units: number): number => (units * TILE_PX) / 1024;

export const PALETTE = {
  grass: '#7fae5a',
  grassDark: '#5f9146',
  grassDeep: '#4b7a38',
  grassLight: '#9cc86c',
  grassSun: '#c4dd86',
  path: '#d9b27a',
  pathEdge: '#a8814f',
  pathLight: '#ecd09d',
  pathRut: '#bf9862',
  bank: '#c9ab74',
  earth: '#7a5634',
  earthDark: '#4f3620',
  waterShallow: '#6cc0cf',
  waterMid: '#3c93b9',
  waterDeep: '#235f88',
  foam: '#d8f1f4',
  treeDark: '#1f3d27',
  tree: '#2f5a37',
  treeMid: '#3f7140',
  treeLight: '#6a9d52',
  treeSun: '#a9c766',
  pine: '#24503a',
  pineLight: '#4f8a55',
  bark: '#6b4428',
  barkDark: '#3f2715',
  barkLight: '#9a6a40',
  rock: '#9a9a8e',
  rockDark: '#6a6b62',
  rockDeep: '#4d4e47',
  rockLight: '#cfcdbf',
  moss: '#7f9a4c',
  wood: '#8a5a32',
  woodDark: '#5e3a1f',
  woodDeep: '#3a2313',
  woodLight: '#c99159',
  log: '#9a5a26',
  logLight: '#c98a4e',
  logDark: '#5e3417',
  endGrain: '#e8bd84',
  endGrainDark: '#c4904f',
  cream: '#fff6e3',
  gold: '#f6b94f',
  ink: '#2b1a0e',
  shadow: 'rgba(28, 38, 30, 0.34)',
} as const;
export const P = PALETTE;

/** Colour of every cast shadow (cool, so the warm light reads as golden hour). */
export const SHADOW_RGB = '24, 34, 40';

/** A small deterministic generator (presentation only, seeded by the map). */
export const rng = (seed: number): (() => number) => {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
};

export const canvas = (w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] => {
  const c = document.createElement('canvas');
  c.width = Math.ceil(w);
  c.height = Math.ceil(h);
  // Painted once and uploaded: a CPU-backed canvas skips GPU canvas setup and
  // readback, which is far cheaper for one-off painting (and on software GL).
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas unavailable');
  return [c, ctx];
};

export const ellipse = (ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, fill: string, rotation = 0): void => {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(0.01, rx), Math.max(0.01, ry), rotation, 0, Math.PI * 2);
  ctx.fill();
};

export const roundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number | number[]): void => {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
};

/** A soft-edged shadow ellipse (fades out over its outer `soft` fraction). */
export const softShadow = (ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, alpha: number, rotation = 0, soft = 0.55): void => {
  if (rx <= 0 || ry <= 0) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.scale(1, ry / rx);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  g.addColorStop(0, `rgba(${SHADOW_RGB}, ${alpha})`);
  g.addColorStop(Math.max(0, 1 - soft), `rgba(${SHADOW_RGB}, ${alpha})`);
  g.addColorStop(1, `rgba(${SHADOW_RGB}, 0)`);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
};

export type Tones = { light: string; base: string; dark: string };

/**
 * Fills an ellipse as a lit volume: a radial gradient whose bright focus
 * faces the light (upper left) and whose rim falls into shade.
 */
export const shadedEllipse = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rotation: number,
  tones: Tones,
  strength = 0.42
): void => {
  if (rx <= 0.01 || ry <= 0.01) return;
  const focus = lightFocus(rx, ry, rotation, strength);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.scale(rx, ry);
  const g = ctx.createRadialGradient(focus.x, focus.y, 0, focus.x * 0.35, focus.y * 0.35, 1.18);
  g.addColorStop(0, tones.light);
  g.addColorStop(0.5, tones.base);
  g.addColorStop(1, tones.dark);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
};

/** Clips to an ellipse for the duration of `draw`. */
export const withEllipseClip = (ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, rotation: number, draw: () => void): void => {
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(0.01, rx), Math.max(0.01, ry), rotation, 0, Math.PI * 2);
  ctx.clip();
  draw();
  ctx.restore();
};

/** A linear gradient from `a` to `b` between two points. */
export const linear = (ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, stops: [number, string][]): CanvasGradient => {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [at, color] of stops) g.addColorStop(at, color);
  return g;
};

/** Adds an ellipse as its own subpath. */
export const addEllipse = (path: Path2D, x: number, y: number, rx: number, ry: number, rotation = 0): void => {
  path.moveTo(x + rx * Math.cos(rotation), y + rx * Math.sin(rotation));
  path.ellipse(x, y, Math.max(0.01, rx), Math.max(0.01, ry), rotation, 0, Math.PI * 2);
};

/**
 * Collects many small shapes by style and draws each style once. Hundreds
 * of separate fills cost a draw call each (slow on software-rendered
 * canvases); one path per style costs one. Styles draw in the order they
 * were first used.
 */
export class Batch {
  private readonly entries = new Map<string, { kind: 'fill' | 'stroke'; style: string; width: number; path: Path2D }>();

  private get(kind: 'fill' | 'stroke', style: string, width: number): Path2D {
    const key = `${kind}|${style}|${width}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { kind, style, width, path: new Path2D() };
      this.entries.set(key, entry);
    }
    return entry.path;
  }

  fill(style: string): Path2D {
    return this.get('fill', style, 0);
  }

  stroke(style: string, width: number): Path2D {
    return this.get('stroke', style, width);
  }

  ellipse(style: string, x: number, y: number, rx: number, ry: number, rotation = 0): void {
    addEllipse(this.fill(style), x, y, rx, ry, rotation);
  }

  line(style: string, width: number, x0: number, y0: number, x1: number, y1: number): void {
    const p = this.stroke(style, width);
    p.moveTo(x0, y0);
    p.lineTo(x1, y1);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const e of this.entries.values()) {
      if (e.kind === 'fill') {
        ctx.fillStyle = e.style;
        ctx.fill(e.path);
      } else {
        ctx.strokeStyle = e.style;
        ctx.lineWidth = e.width;
        ctx.stroke(e.path);
      }
    }
    ctx.restore();
    this.entries.clear();
  }
}
