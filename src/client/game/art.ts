/**
 * Procedural art, painted once per challenge with the 2D canvas and handed
 * to Phaser as textures (nothing to download). The look: a cosy river
 * valley at golden hour, seen top-down with a 3/4 tilt, so tall things
 * (the beaver, trees, rocks, the lodge, bridge rails) show their sides and
 * y-sort, and one warm light from the upper left casts every shadow to the
 * lower right. Shapes still favour readable silhouettes: outlines on every
 * actor, logs that contrast with grass, water clearly darker than land,
 * and bridge states told apart by dashes, partial planks and rails rather
 * than colour alone.
 */

export { BEAVER, BEAVER_POSE, BEAVER_POSES, BEAVER_TAIL, beaverFrame, paintBeaverAtlas } from './art/beaver.ts';
export { P, PALETTE, rng, TILE_PX, unitsToPx, WORLD_PX, WORLD_TILES, canvas } from './art/core.ts';
export { paintArrow, paintCaustics, paintChip, paintDrop, paintPuff, paintRing, paintRipple, paintSpark } from './art/effects.ts';
export { facingAngle, growFromEnd, inRect, projectPoint, uprightAngle, viewOf, walkPose } from './art/geometry.ts';
export { BIRCH_VARIANTS, BUSH_VARIANTS, layoutDecorations, layoutProps, lodgeBase, PINE_VARIANTS, ROCK_VARIANTS, TREE_VARIANTS, type Decoration, type PropPlacement } from './art/layout.ts';
export { paintArtKit, spriteOf, type ArtKit } from './art/kit.ts';
export { BRIDGE, LOG, paintBadge, paintBridge, paintLog, paintShadow, paintStake, ROPE, STAKE, type BridgeArt } from './art/pieces.ts';
export { LODGE, paintBirch, paintBush, paintLodge, paintPine, paintRock, paintTree, type PropSprite } from './art/props.ts';
export { bakeProps, BORDER_TINT, drawProps, paintGround, paintTerrain, ripplePoints, waterTiles } from './art/terrain.ts';

import type { BridgeSpec } from '../../shared/contracts/manifest.ts';
import { TILE_PX, WORLD_TILES } from './art/core.ts';

/** A bridge's footprint in texture pixels, and whether it runs east-west. */
export const bridgeBox = (bridge: BridgeSpec, n = WORLD_TILES): { x: number; y: number; w: number; h: number; horizontal: boolean } => {
  const xs = bridge.cells.map((cell) => cell % n);
  const ys = bridge.cells.map((cell) => Math.floor(cell / n));
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = (Math.max(...xs) - minX + 1) * TILE_PX;
  const h = (Math.max(...ys) - minY + 1) * TILE_PX;
  return { x: minX * TILE_PX, y: minY * TILE_PX, w, h, horizontal: w >= h };
};
