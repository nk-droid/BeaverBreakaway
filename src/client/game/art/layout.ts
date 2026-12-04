import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { Tile } from '../../../shared/contracts/rules.ts';
import { rng, TILE_PX, unitsToPx } from './core.ts';

/**
 * Where the tall props and decorations stand. Shared by the ground painter
 * (which bakes shadows and the parts nothing walks behind), the scene (which
 * y-sorts the rest against the beaver) and the map snapshots, so everything
 * agrees. Positions are presentation only: the engine's blocked tiles
 * decide collision.
 */

export type PropKind = 'tree' | 'pine' | 'birch' | 'rock';

export type PropPlacement = {
  kind: PropKind;
  /** Tile index in the manifest grid. */
  tile: number;
  /** Ground point (texture px) the sprite stands on; also its depth key. */
  x: number;
  y: number;
  variant: number;
  scale: number;
  /** On the outer ring of the map (drawn a little darker, as deeper forest). */
  border: boolean;
  /**
   * The top row and side columns of the border forest: nothing can ever walk
   * behind them, so they are painted into the static ground instead of being
   * y-sorted sprites (fewer draws every frame).
   */
  baked: boolean;
  /** An extra tree filling the border forest between tiles (no tile of its own). */
  filler: boolean;
};

/** Low ground decoration, always painted into the ground. */
export type Decoration = { kind: 'bush' | 'flowers'; x: number; y: number; variant: number; scale: number };

export const TREE_VARIANTS = 3;
export const PINE_VARIANTS = 3;
export const BIRCH_VARIANTS = 2;
export const ROCK_VARIANTS = 5;
export const BUSH_VARIANTS = 3;

const VARIANTS: Record<PropKind, number> = { tree: TREE_VARIANTS, pine: PINE_VARIANTS, birch: BIRCH_VARIANTS, rock: ROCK_VARIANTS };

export const layoutProps = (manifest: DailyManifest): PropPlacement[] => {
  const n = manifest.world.widthTiles;
  const T = TILE_PX;
  const rand = rng(manifest.seed ^ 0x2c1b3c6d);
  const out: PropPlacement[] = [];
  const pickKind = (r: number, weights: [PropKind, number][]): PropKind => {
    let acc = 0;
    for (const [kind, w] of weights) {
      acc += w;
      if (r < acc) return kind;
    }
    return weights[weights.length - 1]![0];
  };
  manifest.world.tiles.forEach((tile, i) => {
    const tx = i % n;
    const ty = Math.floor(i / n);
    const pick = rand();
    const size = rand();
    const jx = rand() - 0.5;
    const jy = rand() - 0.5;
    if (tile === Tile.TREE) {
      const border = tx === 0 || ty === 0 || tx === n - 1 || ty === n - 1;
      const bottom = ty === n - 1;
      // Pines are tall, so they stand only where nothing walks behind them:
      // the top row and the side columns of the border forest.
      const kind = border
        ? bottom
          ? pickKind(pick, [['tree', 0.75], ['birch', 0.25]])
          : pickKind(pick, [['pine', 0.45], ['tree', 0.37], ['birch', 0.18]])
        : pickKind(pick, [['tree', 0.75], ['birch', 0.25]]);
      out.push({
        kind,
        tile: i,
        x: tx * T + T / 2 + jx * (border ? 18 : 6),
        y: ty * T + T * 0.86 + jy * (border ? 10 : 4),
        variant: Math.floor(rand() * VARIANTS[kind]),
        scale: border ? 0.9 + size * 0.38 : 0.94 + size * 0.14,
        border,
        baked: border && !bottom,
        filler: false,
      });
    } else if (tile === Tile.ROCK) {
      out.push({ kind: 'rock', tile: i, x: tx * T + T / 2 + jx * 6, y: ty * T + T * 0.74 + jy * 2, variant: Math.floor(rand() * ROCK_VARIANTS), scale: 0.92 + size * 0.16, border: false, baked: false, filler: false });
    }
  });
  // Fill the border forest: extra trees between and behind the ring (top and sides only).
  manifest.world.tiles.forEach((tile, i) => {
    const tx = i % n;
    const ty = Math.floor(i / n);
    if (tile !== Tile.TREE) return;
    const top = ty === 0 && tx > 0 && tx < n - 1;
    const side = (tx === 0 || tx === n - 1) && ty > 0 && ty < n - 1;
    if (!top && !side) return;
    const r = rand();
    const size = rand();
    const variant = rand();
    if (r > 0.7) return;
    const kind: PropKind = r < 0.35 ? 'pine' : r < 0.58 ? 'tree' : 'birch';
    const x = top ? tx * T + T + (rand() - 0.5) * 10 : tx === 0 ? 6 + rand() * 10 : n * T - 6 - rand() * 10;
    const y = top ? T * 0.35 + rand() * 8 : ty * T + T * 0.45 + rand() * 10;
    out.push({ kind, tile: i, x, y, variant: Math.floor(variant * VARIANTS[kind]), scale: 0.8 + size * 0.3, border: true, baked: true, filler: true });
  });
  return out;
};

/**
 * Bushes and flower clumps. Undergrowth darkens the inner edge of the border
 * forest; in the field, decorations keep clear of every log (and the tiles
 * around it), the bridge anchors, the start, paths and the lodge's ring, so
 * they never hide anything that matters.
 */
export const layoutDecorations = (manifest: DailyManifest): Decoration[] => {
  const n = manifest.world.widthTiles;
  const T = TILE_PX;
  const tiles = manifest.world.tiles;
  const rand = rng(manifest.seed ^ 0x6d2b79f5);
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= n || y >= n ? Tile.TREE : tiles[y * n + x]!);
  const keepClear = new Set<number>();
  const clearAround = (wx: number, wy: number, reach: number): void => {
    const tx = Math.floor(wx / manifest.world.tileSizeUnits);
    const ty = Math.floor(wy / manifest.world.tileSizeUnits);
    for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) keepClear.add((ty + dy) * n + (tx + dx));
  };
  for (const log of manifest.logs) clearAround(log.positionX, log.positionY, 1);
  for (const bridge of manifest.bridges) for (const a of bridge.anchors) clearAround(a.positionX, a.positionY, 1);
  clearAround(manifest.playerStart.positionX, manifest.playerStart.positionY, 1);
  clearAround(manifest.lodge.positionX, manifest.lodge.positionY, 2);
  const out: Decoration[] = [];
  // Undergrowth along the inside edge of the border forest.
  for (let i = 0; i < n; i += 1) {
    const spots: [number, number][] = [
      [i * T + T / 2, T - 4],
      [i * T + T / 2, n * T - 2],
      [T - 6, i * T + T * 0.85],
      [n * T - T + 6, i * T + T * 0.85],
    ];
    for (const [x, y] of spots) {
      if (rand() < 0.35) continue;
      out.push({ kind: 'bush', x: x + (rand() - 0.5) * 20, y: y + (rand() - 0.5) * 4, variant: 2, scale: 0.9 + rand() * 0.45 });
    }
  }
  // Field decorations.
  let bushes = 0;
  let flowers = 0;
  tiles.forEach((tile, i) => {
    const tx = i % n;
    const ty = Math.floor(i / n);
    if (tile !== Tile.GRASS || keepClear.has(i) || tx < 2 || ty < 2 || tx > n - 3 || ty > n - 3) return;
    // Bushes gather at the feet of trees and rocks, sparser along the water.
    let near = 0.03;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const t = at(tx + dx, ty + dy);
      if (t === Tile.TREE || t === Tile.ROCK) near = 0.32;
      else if (t === Tile.WATER) near = Math.max(near, 0.1);
    }
    const r = rand();
    const x = tx * T + 12 + rand() * (T - 24);
    const y = ty * T + 18 + rand() * (T - 26);
    if (bushes < n && r < near) {
      bushes += 1;
      out.push({ kind: 'bush', x, y, variant: rand() < 0.35 ? 1 : 0, scale: 0.75 + rand() * 0.3 });
    } else if (flowers < n && r > 0.95) {
      flowers += 1;
      out.push({ kind: 'flowers', x, y, variant: Math.floor(rand() * 3), scale: 0.8 + rand() * 0.4 });
    }
  });
  return out;
};

/** The lodge sprite's ground point (its door sill): a little behind the bank ring's centre. */
export const lodgeBase = (manifest: DailyManifest): { x: number; y: number } => ({
  x: unitsToPx(manifest.lodge.positionX),
  y: unitsToPx(manifest.lodge.positionY) - TILE_PX * 0.3,
});
