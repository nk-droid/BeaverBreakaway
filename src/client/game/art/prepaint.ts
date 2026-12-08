import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { leanRendering } from '../render-policy.ts';
import { paintHatAtlasAsync } from './rivals.ts';
import { paintBeaverAtlas, paintBeaverAtlasAsync } from './beaver.ts';
import { TILE_PX } from './core.ts';
import { paintArrow, paintCaustics, paintChip, paintDrop, paintPuff, paintRing, paintRipple, paintSpark } from './effects.ts';
import { KIT_PARTS, spriteOf, type ArtKit } from './kit.ts';
import { paintCloudShadow, paintGlow, paintMote } from './light.ts';
import { layoutDecorations, layoutProps, lodgeBase } from './layout.ts';
import { paintBadge, paintBridge, paintLog, paintRopeCore, paintRopeEdge, paintShadow, paintStake, type BridgeArt } from './pieces.ts';
import { LODGE } from './props.ts';
import { bakeProps, paintCausticLayer, paintTerrain } from './terrain.ts';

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
  'rope-edge': paintRopeEdge,
  'rope-core': paintRopeCore,
  glow: paintGlow,
  cloud: paintCloudShadow,
  mote: paintMote,
} as const;

export type PieceName = keyof typeof PIECES;
export type BeaverAtlas = ReturnType<typeof paintBeaverAtlas>;

export type SceneArt = {
  kit: ArtKit;
  pieces: Readonly<Partial<Record<PieceName, HTMLCanvasElement>>>;
  beaver: BeaverAtlas;
  terrain: HTMLCanvasElement;
  causticLayers: readonly [HTMLCanvasElement, HTMLCanvasElement] | null;
  bridge(length: number, horizontal: boolean): BridgeArt;
  badge(cost: number): HTMLCanvasElement;
};

const kit: Partial<ArtKit> = {};
let pieces: Partial<Record<PieceName, HTMLCanvasElement>> | null = null;
let beaver: BeaverAtlas | null = null;
let terrain: {
  key: string;
  canvas: HTMLCanvasElement;
  baked: boolean;
  caustics: readonly [HTMLCanvasElement, HTMLCanvasElement] | null;
} | null = null;
const bridges = new Map<string, BridgeArt>();
const badges = new Map<number, HTMLCanvasElement>();
let challengeKey = '';

const terrainKey = (manifest: DailyManifest): string => `${manifest.challengeId}:${manifest.contentHash}:${leanRendering() ? 'lean' : 'full'}`;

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
  ...(Object.keys(KIT_PARTS) as (keyof ArtKit)[]).filter((part) => !leanRendering() || part !== 'bush').map((part) => () => {
    if (part === 'bush' && !leanRendering() && kit.bush?.length === 0) kit.bush = KIT_PARTS.bush();
    else (kit as Record<string, unknown>)[part] ??= KIT_PARTS[part]();
  }),
  () => {
    if (leanRendering()) kit.bush ??= [];
    if (!pieces || (!leanRendering() && !pieces.cloud)) {
      pieces = Object.fromEntries(
        Object.entries(PIECES)
          .filter(([name]) => !leanRendering() || ['log', 'shadow', 'stake', 'arrow', 'rope-edge', 'rope-core'].includes(name))
          .map(([name, paint]) => [name, paint()]),
      );
    }
  },
  () => {
    // 1x on phones: a quarter of the source/GPU pixels, with identical world
    // size, facings and poses. Desktop retains the detailed 2x atlas.
    const resolution = leanRendering() ? 1 : 2;
    if (beaver?.resolution !== resolution) beaver = paintBeaverAtlas(resolution);
  },
  () => {
    const key = terrainKey(manifest);
    if (terrain?.key === key) return;
    const full = kit as ArtKit;
    const props = layoutProps(manifest);
    const base = lodgeBase(manifest);
    const scale = leanRendering() ? 0.5 : 1;
    const canvas = paintTerrain(manifest, {
      props,
      decorations: leanRendering() ? [] : layoutDecorations(manifest),
      lodge: { x: base.x, y: base.y, scale: LODGE_SCALE, rx: LODGE.rx, height: LODGE.height },
      bushes: full.bush ?? [],
    }, scale);
    terrain = { key, canvas, baked: false, caustics: null };
  },
  () => {
    const key = terrainKey(manifest);
    if (!terrain || terrain.key !== key || terrain.baked) return;
    const full = kit as ArtKit;
    const scale = leanRendering() ? 0.5 : 1;
    bakeProps(terrain.canvas, layoutProps(manifest), spriteOf(full), scale);
    terrain.caustics = leanRendering() || !pieces?.['caustic-0'] || !pieces['caustic-1']
      ? null
      : [paintCausticLayer(manifest, pieces['caustic-0']), paintCausticLayer(manifest, pieces['caustic-1'])];
    terrain.baked = true;
  },
  () => {
    const nextChallenge = `${manifest.challengeId}:${manifest.contentHash}`;
    if (challengeKey !== nextChallenge) {
      challengeKey = nextChallenge;
      bridges.clear();
      badges.clear();
    }
    for (const spec of manifest.bridges) {
      const { length, horizontal } = bridgeLength(spec.cells, manifest.world.widthTiles);
      bridgeArt(length, horizontal);
      badgeArt(spec.cost);
    }
  },
];

const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Paints everything the round will need for `manifest`, yielding between pieces. */
const preparing = new Map<string, Promise<void>>();
export const prepaint = (manifest: DailyManifest, pause: () => Promise<void> = nextTask): Promise<void> => {
  if (isPrepainted(manifest)) return Promise.resolve();
  const key = terrainKey(manifest);
  const existing = preparing.get(key);
  if (existing) return existing;
  const job = (async () => {
    const start = performance.now();
    let busy = 0;
    if (beaver?.resolution !== 1 && leanRendering()) beaver = await paintBeaverAtlasAsync(1, pause);
    for (const step of steps(manifest)) {
      const t = performance.now();
      step();
      busy += performance.now() - t;
      await pause();
    }
    performance.measure?.('bb-prepaint', { start, detail: { paintMs: Math.round(busy) } });
  })().finally(() => preparing.delete(key));
  preparing.set(key, job);
  return job;
};

/** Seat hats are prepared ahead of entry on a single compact atlas. */
export const prepaintLive = async (manifest: DailyManifest, slots: readonly number[]): Promise<void> => {
  await prepaint(manifest);
  await paintHatAtlasAsync(slots, beaver!.resolution, nextTask);
};

/** Releases the CPU terrain/caustic canvases once Phaser has uploaded them to GPU textures. */
export const releaseTerrainCpu = (): void => {
  terrain = null;
};

/** Whether `manifest`'s round is already fully painted. */
export const isPrepainted = (manifest: DailyManifest): boolean =>
  terrain?.key === terrainKey(manifest) && terrain.baked && pieces !== null && (leanRendering() || !!pieces.cloud) && beaver?.resolution === (leanRendering() ? 1 : 2) && kit.lodge !== undefined;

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
    causticLayers: terrain!.caustics,
    bridge: bridgeArt,
    badge: badgeArt,
  };
};
