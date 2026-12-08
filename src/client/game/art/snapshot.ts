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

/** A played route, in world units, as the results screen draws it. */
export type RouteArt = {
  /** Positions along the route with the number of logs carried there. */
  samples: readonly { x: number; y: number; carried: number }[];
  deposits: readonly { x: number; y: number; count: number }[];
  builds: readonly { x: number; y: number }[];
  start: { x: number; y: number };
  /** Where the round ended (the beaver is drawn there), with its engine facing. */
  finish: { x: number; y: number; facing: number };
};

export type SnapshotOptions = {
  /** Draw the beaver at its start position. */
  showStart?: boolean;
  /** Draw bridge cost badges. */
  showCosts?: boolean;
  /** Bridges drawn built (results route) instead of as a dashed, costed site. */
  openBridges?: ReadonlySet<string>;
  /** Logs drawn faded (picked up on the route). */
  fadedLogs?: ReadonlySet<string>;
  /** Leave the logs out entirely (the replay draws them itself). */
  hideLogs?: boolean;
  /** A played route drawn over the map, ending at the beaver. */
  route?: RouteArt;
};

type Kit = ArtKit & {
  log: HTMLCanvasElement;
  stake: HTMLCanvasElement;
  beavers: Map<string, HTMLCanvasElement>;
  badges: Map<number, HTMLCanvasElement>;
  bridges: Map<string, BridgeArt>;
};

let kit: Kit | null = null;
const getKit = (): Kit => {
  kit ??= { ...paintArtKit(), log: paintLog(), stake: paintStake(), beavers: new Map(), badges: new Map(), bridges: new Map() };
  return kit;
};

/** One beaver frame (view 0-7, pose 0-6), painted on first use. */
export const beaverSprite = (view: number, pose: number): HTMLCanvasElement => {
  const k = getKit();
  const key = `${view}:${pose}`;
  let frame = k.beavers.get(key);
  if (!frame) {
    frame = paintBeaverFrame(view, pose);
    k.beavers.set(key, frame);
  }
  return frame;
};

/** A bridge deck (and front rail) for a span, painted on first use. */
export const bridgeSprite = (length: number, horizontal: boolean): BridgeArt => {
  const k = getKit();
  const key = `${length}:${horizontal ? 'h' : 'v'}`;
  let art = k.bridges.get(key);
  if (!art) {
    art = paintBridge(length, horizontal);
    k.bridges.set(key, art);
  }
  return art;
};

/** Sizes for one snapshot: world-to-device scale and how much the key pieces are enlarged. */
export type SnapshotScale = { scale: number; css: number; boost: number; logScale: number; beaverScale: number; unit: number };

export const snapshotScale = (manifest: DailyManifest, px: number, cssSize: number): SnapshotScale => {
  const world = manifest.world.widthTiles * TILE_PX;
  const css = cssSize / world;
  const boost = Math.min(2.2, Math.max(1, (PHONE_SCALE / css) ** 0.5));
  return {
    scale: px / world,
    css,
    boost,
    logScale: SCENE.log * Math.min(boost, 1.9),
    beaverScale: SCENE.beaver * Math.min(boost, 2),
    unit: TILE_PX / manifest.world.tileSizeUnits,
  };
};

/** The angle a map log lies at (the same rule as the game). */
export const logAngle = (id: string): number => ((((id.charCodeAt(id.length - 1) * 37) % 60) - 30) * Math.PI) / 180;

/** A log lying at (x, y) world px, with its shadow unless faded. */
export const drawLogAt = (ctx: CanvasRenderingContext2D, x: number, y: number, angle: number, logScale: number, boost: number, alpha = 1, lift = 0): void => {
  const k = getKit();
  ctx.save();
  ctx.globalAlpha = alpha;
  if (alpha > 0.6) softShadow(ctx, x + 3 * boost, y + 5 * boost, 20 * logScale, 6 * logScale, 0.5, angle);
  ctx.translate(x, y - lift);
  ctx.rotate(angle);
  const w = LOG.w * logScale;
  const h = LOG.h * logScale;
  ctx.drawImage(k.log, -w / 2, -h / 2, w, h);
  ctx.restore();
};

/** The beaver standing at (x, y) world px, facing an engine direction, with its shadow. */
export const drawBeaverAt = (ctx: CanvasRenderingContext2D, x: number, y: number, facing: number, pose: number, beaverScale: number): void => {
  const view = (((Math.round(facing / 32) % 8) + 8) % 8) as number;
  softShadow(ctx, x + 4, y + 3, 20 * beaverScale, 12 * beaverScale, 0.55);
  const frame = beaverSprite(view, pose);
  ctx.drawImage(frame, x - BEAVER.ox * beaverScale, y - BEAVER.oy * beaverScale, BEAVER.w * beaverScale, BEAVER.h * beaverScale);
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
  const { scale, boost, logScale, beaverScale, unit } = snapshotScale(manifest, px, cssSize);
  const detail = Math.min(1, Math.max(0.12, (cssSize - 50) / 420));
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
      const art = bridgeSprite(length, b.horizontal);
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
  if (!options.hideLogs) {
    for (const log of manifest.logs) {
      const x = log.positionX * unit;
      const y = log.positionY * unit;
      const faded = options.fadedLogs?.has(log.id) ?? false;
      sorted.push({ y, draw: () => drawLogAt(ctx, x, y, logAngle(log.id), logScale, boost, faded ? 0.3 : 1) });
    }
  }
  const finish = options.route?.finish;
  if (options.showStart || finish) {
    const x = finish ? finish.x * unit : manifest.playerStart.positionX * unit;
    const y = finish ? finish.y * unit : manifest.playerStart.positionY * unit;
    // Drawn after the route so it stands on top of its own line.
    if (!options.route) sorted.push({ y, draw: () => drawBeaverAt(ctx, x, y, finish?.facing ?? 64, 4, beaverScale) });
  }
  sorted.sort((a, b) => a.y - b.y);
  for (const d of sorted) d.draw();
  if (options.route) {
    const cssPx = 1 / snapshotScale(manifest, px, cssSize).css;
    paintRoute(ctx, options.route, unit, cssPx, 'lines');
    const f = options.route.finish;
    drawBeaverAt(ctx, f.x * unit, f.y * unit, f.facing, 4, beaverScale);
    // Markers last, so the beaver never hides a deposit.
    paintRoute(ctx, options.route, unit, cssPx, 'markers');
  }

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

const WARM_FROM = [255, 214, 110];
const WARM_TO = [226, 98, 43];

/** The line for a load: thin, light and dashed when empty; thicker and warmer the more logs are carried. */
export const routeStyle = (carried: number): { color: string; width: number; dash: number } => {
  if (carried <= 0) return { color: 'rgba(255, 246, 227, 0.9)', width: 1.3, dash: 3 };
  const t = Math.min(1, (carried - 1) / 11);
  const c = WARM_FROM.map((v, i) => Math.round(v + (WARM_TO[i]! - v) * t));
  return { color: `rgb(${c[0]}, ${c[1]}, ${c[2]})`, width: 1.8 + carried * 0.22, dash: 0 };
};

/**
 * The played route over the map: smooth runs coloured by the load carried
 * (with a dark edge so they read on grass and water), a flag at the start,
 * a hammer where a bridge was built and a "+N" pill at every deposit.
 * `cssPx` is world pixels per CSS pixel, so line widths stay the same on
 * screen at any size.
 */
const paintRoute = (ctx: CanvasRenderingContext2D, route: RouteArt, unit: number, cssPx: number, layer: 'lines' | 'markers'): void => {
  if (layer === 'markers') {
    paintMarkers(ctx, route, unit, cssPx);
    return;
  }
  const pts = route.samples.map((p) => ({ x: p.x * unit, y: p.y * unit, c: p.carried }));
  if (pts.length < 2) return;
  const runs: { from: number; to: number; c: number }[] = [];
  let from = 0;
  for (let i = 1; i < pts.length; i += 1) {
    if (pts[i]!.c !== pts[from]!.c || i === pts.length - 1) {
      runs.push({ from, to: i, c: pts[from]!.c });
      from = i;
    }
  }
  const trace = (run: { from: number; to: number }): void => {
    ctx.beginPath();
    ctx.moveTo(pts[run.from]!.x, pts[run.from]!.y);
    for (let i = run.from + 1; i < run.to; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
    ctx.lineTo(pts[run.to]!.x, pts[run.to]!.y);
  };
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const run of runs) {
    const style = routeStyle(run.c);
    trace(run);
    ctx.strokeStyle = 'rgba(43, 26, 14, 0.45)';
    ctx.lineWidth = (style.width + 1.6) * cssPx;
    ctx.setLineDash([]);
    ctx.stroke();
  }
  for (const run of runs) {
    const style = routeStyle(run.c);
    trace(run);
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width * cssPx;
    ctx.setLineDash(style.dash ? [style.dash * cssPx, style.dash * 1.1 * cssPx] : []);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();
};

/** The route's markers: the start flag, a hammer per build and a "+N" pill per deposit. */
const paintMarkers = (ctx: CanvasRenderingContext2D, route: RouteArt, unit: number, cssPx: number): void => {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Start: a little flag.
  const sx = route.start.x * unit;
  const sy = route.start.y * unit;
  ctx.lineWidth = 1.6 * cssPx;
  ctx.strokeStyle = '#2b1a0e';
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(sx, sy - 14 * cssPx);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(sx, sy - 14 * cssPx);
  ctx.lineTo(sx + 9 * cssPx, sy - 11 * cssPx);
  ctx.lineTo(sx, sy - 8 * cssPx);
  ctx.closePath();
  ctx.fillStyle = '#fff6e3';
  ctx.fill();
  ctx.stroke();
  // Builds: a hammer in a cream disc.
  for (const b of route.builds) {
    const x = b.x * unit + 10 * cssPx;
    const y = b.y * unit - 12 * cssPx;
    ctx.beginPath();
    ctx.arc(x, y, 8 * cssPx, 0, Math.PI * 2);
    ctx.fillStyle = '#fff6e3';
    ctx.fill();
    ctx.lineWidth = 1.4 * cssPx;
    ctx.strokeStyle = '#2b1a0e';
    ctx.stroke();
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.7);
    ctx.fillStyle = '#8a5a32';
    ctx.fillRect(-0.9 * cssPx, -1 * cssPx, 1.8 * cssPx, 7 * cssPx);
    ctx.fillStyle = '#5c5e58';
    ctx.fillRect(-4 * cssPx, -4.5 * cssPx, 8 * cssPx, 3.6 * cssPx);
    ctx.restore();
  }
  // Deposits: "+N" pills, stacked where several land together.
  const placed: { x: number; y: number }[] = [];
  ctx.font = `800 ${11 * cssPx}px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const h = 15 * cssPx;
  for (const d of route.deposits) {
    let x = d.x * unit;
    let y = d.y * unit - 16 * cssPx;
    // Stack upward; near the top edge, stack below the point instead.
    let step = -15 * cssPx;
    while (placed.some((p) => Math.abs(p.x - x) < 30 * cssPx && Math.abs(p.y - y) < 15 * cssPx)) {
      y += step;
      if (y - h / 2 < 3 * cssPx && step < 0) {
        step = 15 * cssPx;
        y = d.y * unit + 16 * cssPx;
      }
    }
    placed.push({ x, y });
    const label = `+${d.count}`;
    const w = ctx.measureText(label).width + 10 * cssPx;
    x = Math.max(w / 2 + 2 * cssPx, x);
    roundRect(ctx, x - w / 2, y - h / 2, w, h, h / 2);
    ctx.fillStyle = '#f6b94f';
    ctx.fill();
    ctx.lineWidth = 1.4 * cssPx;
    ctx.strokeStyle = '#3a2313';
    ctx.stroke();
    ctx.fillStyle = '#3a2313';
    ctx.fillText(label, x, y + 0.5 * cssPx);
  }
  ctx.restore();
};

/** Releases cached preview sprites/canvases when entering gameplay. */
export const releaseSnapshotKit = (): void => {
  kit = null;
};

/** A snapshot on a fresh canvas (`px` device pixels square). */
export const snapshotCanvas = (manifest: DailyManifest, px: number, cssSize: number, options: SnapshotOptions = {}): HTMLCanvasElement => {
  const [c, ctx] = canvas(px, px);
  paintSnapshot(ctx, manifest, px, cssSize, options);
  return c;
};

