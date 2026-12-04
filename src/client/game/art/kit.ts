import { BIRCH_VARIANTS, BUSH_VARIANTS, PINE_VARIANTS, ROCK_VARIANTS, TREE_VARIANTS, type PropPlacement } from './layout.ts';
import { paintBirch, paintBush, paintLodge, paintPine, paintRock, paintTree, type PropSprite } from './props.ts';

/** Every prop sprite, painted once: what the scene and the map snapshots draw from. */
export type ArtKit = {
  tree: PropSprite[];
  pine: PropSprite[];
  birch: PropSprite[];
  rock: PropSprite[];
  bush: PropSprite[];
  lodge: PropSprite;
};

/** The kit one kind at a time, so a pre-paint can yield between kinds. */
export const KIT_PARTS: { readonly [K in keyof ArtKit]: () => ArtKit[K] } = {
  tree: () => Array.from({ length: TREE_VARIANTS }, (_, v) => paintTree(v)),
  pine: () => Array.from({ length: PINE_VARIANTS }, (_, v) => paintPine(v)),
  birch: () => Array.from({ length: BIRCH_VARIANTS }, (_, v) => paintBirch(v)),
  rock: () => Array.from({ length: ROCK_VARIANTS }, (_, v) => paintRock(v)),
  bush: () => Array.from({ length: BUSH_VARIANTS }, (_, v) => paintBush(v)),
  lodge: () => paintLodge(),
};

export const paintArtKit = (): ArtKit => ({
  tree: KIT_PARTS.tree(),
  pine: KIT_PARTS.pine(),
  birch: KIT_PARTS.birch(),
  rock: KIT_PARTS.rock(),
  bush: KIT_PARTS.bush(),
  lodge: KIT_PARTS.lodge(),
});

export const spriteOf =
  (kit: ArtKit) =>
  (p: PropPlacement): PropSprite =>
    kit[p.kind][p.variant]!;
