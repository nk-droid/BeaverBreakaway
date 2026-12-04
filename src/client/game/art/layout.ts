import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { Tile } from '../../../shared/contracts/rules.ts';
import { rng, TILE_PX, unitsToPx } from './core.ts';

/**
 * Where the tall props stand. Shared by the terrain painter (which bakes
 * their ground shadows) and the scene (which y-sorts their sprites), so a
 * shadow always sits under its tree. Positions are presentation only: the
 * engine's blocked tiles decide collision.
 */

export type PropKind = 'tree' | 'pine' | 'rock';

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
};

export const TREE_VARIANTS = 3;
export const PINE_VARIANTS = 2;
export const ROCK_VARIANTS = 3;

export const layoutProps = (manifest: DailyManifest): PropPlacement[] => {
  const n = manifest.world.widthTiles;
  const T = TILE_PX;
  const rand = rng(manifest.seed ^ 0x2c1b3c6d);
  const out: PropPlacement[] = [];
  manifest.world.tiles.forEach((tile, i) => {
    const tx = i % n;
    const ty = Math.floor(i / n);
    const jx = (rand() - 0.5) * 6;
    const jy = (rand() - 0.5) * 4;
    const pick = rand();
    const size = rand();
    if (tile === Tile.TREE) {
      const border = tx === 0 || ty === 0 || tx === n - 1 || ty === n - 1;
      // Pines are taller, so they only stand where nothing walks behind them:
      // the top row and the side columns of the border forest.
      const pine = border && ty < n - 1 && pick < 0.55;
      out.push({
        kind: pine ? 'pine' : 'tree',
        tile: i,
        x: tx * T + T / 2 + jx,
        y: ty * T + T * 0.86 + jy,
        variant: Math.floor(rand() * (pine ? PINE_VARIANTS : TREE_VARIANTS)),
        scale: (border ? 1.06 : 0.96) + size * 0.1,
        border,
        baked: border && ty < n - 1,
      });
    } else if (tile === Tile.ROCK) {
      out.push({ kind: 'rock', tile: i, x: tx * T + T / 2 + jx, y: ty * T + T * 0.74 + jy * 0.5, variant: Math.floor(rand() * ROCK_VARIANTS), scale: 0.95 + size * 0.12, border: false, baked: false });
    }
  });
  return out;
};

/** The lodge sprite's ground point (its door sill): a little behind the bank ring's centre. */
export const lodgeBase = (manifest: DailyManifest): { x: number; y: number } => ({
  x: unitsToPx(manifest.lodge.positionX),
  y: unitsToPx(manifest.lodge.positionY) - TILE_PX * 0.3,
});
