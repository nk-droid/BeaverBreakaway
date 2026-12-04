import type { BridgeSpec, DailyManifest } from '../../../shared/contracts/manifest.ts';
import { BEAVER, paintBeaverFrame } from './beaver.ts';
import { canvas, roundRect, softShadow, TILE_PX } from './core.ts';
import { paintArtKit, spriteOf, type ArtKit } from './kit.ts';
import { layoutDecorations, layoutProps, lodgeBase } from './layout.ts';
import { LOG, paintBadge, paintBridge, paintLog, paintStake, STAKE, type BridgeArt } from './pieces.ts';
import { LODGE } from './props.ts';
import { drawProps, paintGround } from './terrain.ts';

/**
 * Map snapshots: a small 3/4 diorama of any challenge (the feed card, the
 * launch and no-daily previews, archive thumbnails, the moderator review
 * and the results route), painted with the game's own ground painter and
 * sprites, so every picture of a map looks like the map you play. Pure
 * Canvas2D with no Phaser, loaded lazily behind the instant flat preview.
 *
 * Detail scales with size: below the game's phone scale, logs, the lodge,
 * stakes, the beaver and cost badges are drawn progressively larger than
 * life so they stay readable down to archive thumbnails, and fine ground
 * texture thins out.
 */

export type SnapshotOptions = {
  /** Draw the beaver at its start position. */
  showStart?: boolean;
  /** Draw bridge cost badges. */
  showCosts?: boolean;
  /** Bridges drawn built (results route) instead of as a dashed, costed site. */
  openBridges?: ReadonlySet<string>;
};

type Kit = ArtKit & { log: HTMLCanvasElement; stake: HTMLCanvasElement; beaver: HTMLCanvasElement; badges: Map<number, HTMLCanvasElement>; bridges: Map<string, BridgeArt> };

let kit: Kit | null = null;
const getKit = (): Kit => {
  kit ??= { ...paintArtKit(), log: paintLog(), stake: paintStake(), beaver: paintBeaverFrame(2, 4), badges: new Map(), bridges: new Map() };
  return kit;
};

/** The game draws these at its phone scale (CSS px per world px); smaller snapshots enlarge the key pieces. */
const PHONE_SCALE = 0.24;
/** The scene's sprite scales (kept in step with scene.ts). */
const SCENE = { beaver: 1.7, log: 1.3, lodge: 1.22, stake: 1.3, badge: 1.15 } as const;

const box = (bridge: BridgeSpec, n: number): { x: number; y: number; w: number; h: number; horizontal: boolean } => {
  const xs = bridge.cells.map((cell) => cell % n);
  const ys = bridge.cells.map((cell) => Math.floor(cell / n));
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = (Math.max(...xs) - minX + 1) * TILE_PX;
  const h = (Math.max(...ys) - minY + 1) * TILE_PX;
  return { x: minX * TILE_PX, y: minY * TILE_PX, w, h, horizontal: w >= h };
};

type Drawable = { y: number; draw: () => void };

/**
 * Paints `manifest` into a `px` square of device pixels (`cssSize` CSS px
 * square on screen) from the context's origin, clipped to rounded corners.
 */
export const paintSnapshot = (ctx: CanvasRenderingContext2D, manifest: DailyManifest, px: number, cssSize: number, options: SnapshotOptions = {}): void => {
  const k = getKit();
  const n = manifest.world.widthTiles;
  const world = n * TILE_PX;
  const scale = px / world;
  const css = cssSize / world;
  const boost = Math.min(2.2, Math.max(1, (PHONE_SCALE / css) ** 0.5));
  const detail = Math.min(1, Math.max(0.12, (cssSize - 50) / 420));
  const unit = TILE_PX / manifest.world.tileSizeUnits;
  const props = layoutProps(manifest);
  const decorations = layoutDecorations(manifest);
  const base = lodgeBase(manifest);
  const lodgeScale = SCENE.lodge * Math.min(boost, 1.35);

  ctx.save();
  roundRect(ctx, 0, 0, px, px, px * 0.05);
  ctx.clip();
  paintGround(ctx, manifest, {
    props,
    decorations,
    lodge: { x: base.x, y: base.y, scale: lodgeScale, rx: LODGE.rx, height: LODGE.height },
    bushes: k.bush,
    scale,
    detail,
  });

  ctx.save();
  ctx.scale(scale, scale);
  ctx.imageSmoothingQuality = 'high';
  // Thin lines would vanish when small: keep strokes at least ~1 device pixel.
  const line = (worldWidth: number): number => Math.max(worldWidth, 1.1 / scale);

  // The lodge's bank ring.
  const lodgeX = manifest.lodge.positionX * unit;
  const lodgeY = manifest.lodge.positionY * unit;
  const ring = manifest.lodge.bankRadius * unit;
  ctx.fillStyle = 'rgba(255, 246, 227, 0.1)';
  ctx.beginPath();
  ctx.arc(lodgeX, lodgeY, ring, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 246, 227, 0.85)';
  ctx.lineWidth = line(7);
  ctx.setLineDash([ring * 0.16, ring * 0.12]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Bridges: built decks, or dashed sites.
  const sorted: Drawable[] = [];
  const badges: { x: number; y: number; cost: number }[] = [];
  for (const bridge of manifest.bridges) {
    const b = box(bridge, n);
    const length = b.horizontal ? b.w : b.h;
    if (options.openBridges?.has(bridge.id)) {
      const key = `${length}:${b.horizontal ? 'h' : 'v'}`;
      let art = k.bridges.get(key);
      if (!art) {
        art = paintBridge(length, b.horizontal);
        k.bridges.set(key, art);
      }
      ctx.drawImage(art.deck, b.x - art.ox, b.y - art.oy);
      const rail = art.rail;
      if (rail) sorted.push({ y: b.y + b.h - 8, draw: () => ctx.drawImage(rail, b.x - art.ox, b.y - art.oy) });
      continue;
    }
    const inset = 6;
    const x0 = b.x + (b.horizontal ? -4 : inset);
    const y0 = b.y + (b.horizontal ? inset : -4);
    const w = b.horizontal ? b.w + 8 : b.w - inset * 2;
    const h = b.horizontal ? b.h - inset * 2 : b.h + 8;
    ctx.fillStyle = 'rgba(255, 246, 227, 0.28)';
    ctx.fillRect(x0, y0, w, h);
    ctx.strokeStyle = '#fff6e3';
    ctx.lineWidth = line(5) * Math.min(boost, 1.8);
    const dash = Math.max(12, 9 / scale);
    ctx.setLineDash([dash, dash * 0.66]);
    ctx.strokeRect(x0, y0, w, h);
    ctx.setLineDash([]);
    for (const anchor of bridge.anchors) {
      const ax = anchor.positionX * unit;
      const ay = anchor.positionY * unit;
      const s = (SCENE.stake * Math.min(boost, 1.6)) / STAKE.res;
      sorted.push({ y: ay - TILE_PX * 0.4, draw: () => ctx.drawImage(k.stake, ax - STAKE.ox * STAKE.res * s, ay - STAKE.oy * STAKE.res * s, k.stake.width * s, k.stake.height * s) });
    }
    if (options.showCosts !== false) {
      const bx = b.horizontal ? b.x + b.w / 2 : b.x + b.w > world - TILE_PX * 2 ? b.x - 44 : b.x + b.w + 44;
      const by = !b.horizontal ? b.y + b.h / 2 : b.y < TILE_PX * 1.5 ? b.y + b.h + 40 : b.y - 40;
      badges.push({ x: bx, y: by, cost: bridge.cost });
    }
  }

  // Everything standing up, back to front: trees, rocks, the lodge, stakes, logs and the beaver.
  const sprites = spriteOf(k);
  for (const p of props) sorted.push({ y: p.y, draw: () => drawProps(ctx, [p], sprites) });
  sorted.push({
    y: base.y,
    draw: () => {
      const s = lodgeScale / LODGE.res;
      ctx.drawImage(k.lodge.canvas, base.x - k.lodge.ox * s, base.y - k.lodge.oy * s, k.lodge.canvas.width * s, k.lodge.canvas.height * s);
    },
  });
  const logScale = SCENE.log * Math.min(boost, 1.9);
  for (const log of manifest.logs) {
    const x = log.positionX * unit;
    const y = log.positionY * unit;
    const angle = ((((log.id.charCodeAt(log.id.length - 1) * 37) % 60) - 30) * Math.PI) / 180;
    sorted.push({
      y,
      draw: () => {
        softShadow(ctx, x + 3 * boost, y + 5 * boost, 20 * logScale, 6 * logScale, 0.5, angle);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        const w = LOG.w * logScale;
        const h = LOG.h * logScale;
        ctx.drawImage(k.log, -w / 2, -h / 2, w, h);
        ctx.restore();
      },
    });
  }
  if (options.showStart) {
    const x = manifest.playerStart.positionX * unit;
    const y = manifest.playerStart.positionY * unit;
    const s = SCENE.beaver * Math.min(boost, 2);
    sorted.push({
      y,
      draw: () => {
        softShadow(ctx, x + 4, y + 3, 20 * s, 12 * s, 0.55);
        const w = BEAVER.w * s;
        const h = BEAVER.h * s;
        ctx.drawImage(k.beaver, x - BEAVER.ox * s, y - BEAVER.oy * s, w, h);
      },
    });
  }
  sorted.sort((a, b) => a.y - b.y);
  for (const d of sorted) d.draw();

  // Cost badges on top, never hidden.
  for (const b of badges) {
    let art = k.badges.get(b.cost);
    if (!art) {
      art = paintBadge(b.cost);
      k.badges.set(b.cost, art);
    }
    const s = SCENE.badge * Math.min(boost, 2.4);
    ctx.drawImage(art, b.x - (art.width / 2) * s, b.y - (art.height / 2) * s, art.width * s, art.height * s);
  }
  ctx.restore();
  ctx.restore();
};

/** A snapshot on a fresh canvas (`px` device pixels square). */
export const snapshotCanvas = (manifest: DailyManifest, px: number, cssSize: number, options: SnapshotOptions = {}): HTMLCanvasElement => {
  const [c, ctx] = canvas(px, px);
  paintSnapshot(ctx, manifest, px, cssSize, options);
  return c;
};

