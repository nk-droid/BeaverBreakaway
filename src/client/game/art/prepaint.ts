import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { currentEnv } from '../../shell/device.ts';
import { paintBeaverAtlas } from './beaver.ts';
import { TILE_PX } from './core.ts';
import { paintArrow, paintCaustics, paintChip, paintDrop, paintPuff, paintRing, paintRipple, paintSpark } from './effects.ts';
import { KIT_PARTS, spriteOf, type ArtKit } from './kit.ts';
import { paintCloudShadow, paintGlow, paintMote } from './light.ts';
import { layoutDecorations, layoutProps, lodgeBase } from './layout.ts';
import { paintBadge, paintBridge, paintLog, paintShadow, paintStake, type BridgeArt } from './pieces.ts';
import { LODGE } from './props.ts';
import { bakeProps, paintTerrain } from './terrain.ts';

/**
 * The round's textures, painted ahead of time. The shell's loading screen
 * calls `prepaint` (through the game module's `prepare`) while it waits,
 * yielding between pieces so the page stays responsive; the scene then
 * takes the finished canvases from `sceneArt` and only hands them to the
 * GPU. Shared pieces are painted once per page; the terrain is kept for
 * the one challenge last prepared (it is the large one).
 */

/** The lodge's scale in the scene: the terrain bakes the lodge's ground shadow at this size. */
export const LODGE_SCALE = 1.22;

const PIECES = {
  log: paintLog,
  shadow: paintShadow,
  stake: paintStake,
  spark: paintSpark,
  chip: paintChip,
  puff: paintPuff,
  ripple: paintRipple,
  drop: paintDrop,
  ring: paintRing,
  'caustic-0': () => paintCaustics(0),
  'caustic-1': () => paintCaustics(1),
  arrow: paintArrow,
  glow: paintGlow,
  cloud: paintCloudShadow,
  mote: paintMote,
} as const;

export type PieceName = keyof typeof PIECES;
export type BeaverAtlas = ReturnType<typeof paintBeaverAtlas>;

export type SceneArt = {
  kit: ArtKit;
  pieces: Readonly<Record<PieceName, HTMLCanvasElement>>;
  beaver: BeaverAtlas;
  terrain: HTMLCanvasElement;
  bridge(length: number, horizontal: boolean): BridgeArt;
  badge(cost: number): HTMLCanvasElement;
};

const kit: Partial<ArtKit> = {};
let pieces: Record<PieceName, HTMLCanvasElement> | null = null;
let beaver: BeaverAtlas | null = null;
let terrain: { key: string; canvas: HTMLCanvasElement } | null = null;
const bridges = new Map<string, BridgeArt>();
const badges = new Map<number, HTMLCanvasElement>();

const terrainKey = (manifest: DailyManifest): string => `${manifest.challengeId}:${manifest.contentHash}`;

const bridgeArt = (length: number, horizontal: boolean): BridgeArt => {
  const key = `${length}:${horizontal ? 'h' : 'v'}`;
  let art = bridges.get(key);
  if (!art) {
    art = paintBridge(length, horizontal);
    bridges.set(key, art);
  }
  return art;
};

const badgeArt = (cost: number): HTMLCanvasElement => {
  let art = badges.get(cost);
  if (!art) {
    art = paintBadge(cost);
    badges.set(cost, art);
  }
  return art;
};

const bridgeLength = (cells: readonly number[], n: number): { length: number; horizontal: boolean } => {
  const xs = cells.map((cell) => cell % n);
  const ys = cells.map((cell) => Math.floor(cell / n));
  const w = (Math.max(...xs) - Math.min(...xs) + 1) * TILE_PX;
  const h = (Math.max(...ys) - Math.min(...ys) + 1) * TILE_PX;
  return w >= h ? { length: w, horizontal: true } : { length: h, horizontal: false };
};

/** The work, in pieces small enough to yield between. Each step is idempotent. */
const steps = (manifest: DailyManifest): (() => void)[] => [
  ...(Object.keys(KIT_PARTS) as (keyof ArtKit)[]).map((part) => () => {
    (kit as Record<string, unknown>)[part] ??= KIT_PARTS[part]();
  }),
  () => {
    pieces ??= Object.fromEntries(Object.entries(PIECES).map(([name, paint]) => [name, paint()])) as Record<PieceName, HTMLCanvasElement>;
  },
  () => {
    // 1x on phones: a quarter of the source/GPU pixels, with identical world
    // size, facings and poses. Desktop retains the detailed 2x atlas.
    beaver ??= paintBeaverAtlas(currentEnv().coarse ? 1 : 2);
  },
  () => {
    const key = terrainKey(manifest);
    if (terrain?.key === key) return;
    const full = kit as ArtKit;
    const props = layoutProps(manifest);
    const base = lodgeBase(manifest);
    const canvas = paintTerrain(manifest, {
      props,
      decorations: layoutDecorations(manifest),
      lodge: { x: base.x, y: base.y, scale: LODGE_SCALE, rx: LODGE.rx, height: LODGE.height },
      bushes: full.bush,
    });
    bakeProps(canvas, props, spriteOf(full));
    terrain = { key, canvas };
  },
  () => {
    for (const spec of manifest.bridges) {
      const { length, horizontal } = bridgeLength(spec.cells, manifest.world.widthTiles);
      bridgeArt(length, horizontal);
      badgeArt(spec.cost);
    }
  },
];

const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Paints everything the round will need for `manifest`, yielding between pieces. */
export const prepaint = async (manifest: DailyManifest, pause: () => Promise<void> = nextTask): Promise<void> => {
  if (isPrepainted(manifest)) return;
  const start = performance.now();
  let busy = 0;
  for (const step of steps(manifest)) {
    const t = performance.now();
    step();
    busy += performance.now() - t;
    await pause();
  }
  // Visible in a performance profile: wall time, with the painting time in the detail.
  performance.measure?.('bb-prepaint', { start, detail: { paintMs: Math.round(busy) } });
};

/** Whether `manifest`'s round is already fully painted. */
export const isPrepainted = (manifest: DailyManifest): boolean =>
  terrain?.key === terrainKey(manifest) && pieces !== null && beaver !== null && kit.lodge !== undefined;

/** The painted art for `manifest`, painting (synchronously) whatever is still missing. */
export const sceneArt = (manifest: DailyManifest): SceneArt => {
  const start = performance.now();
  const ready = isPrepainted(manifest);
  for (const step of steps(manifest)) step();
  performance.measure?.('bb-scene-art', { start, detail: { prepainted: ready } });
  return {
    kit: kit as ArtKit,
    pieces: pieces!,
    beaver: beaver!,
    terrain: terrain!.canvas,
    bridge: bridgeArt,
    badge: badgeArt,
  };
};
