import type { BridgeSpec, DailyManifest } from '../../../shared/contracts/manifest.ts';
import { TRAIN_LEAD, TRAIN_SPACING } from '../train.ts';
import { canvas, roundRect, TILE_PX } from './core.ts';
import { growFromEnd, uprightAngle } from './geometry.ts';
import { bridgeSprite, drawBeaverAt, drawLogAt, logAngle, routeStyle, snapshotCanvas, snapshotScale } from './snapshot.ts';

/**
 * Watch replay: the played round redrawn at any tick over the map's
 * diorama, from the engine trace of the transcript (presentation only, on
 * the device; nothing is sent anywhere). Logs vanish as they are picked up,
 * the log train follows the beaver, the bridge grows while it is built,
 * deposits pop "+N", and the route so far trails behind.
 */

export type ReplayData = {
  ticks: number;
  x: Float32Array;
  y: Float32Array;
  carried: Uint8Array;
  facing: Uint16Array;
  score: Uint16Array;
  pickups: readonly { logId: string; tick: number }[];
  deposits: readonly { x: number; y: number; count: number; tick: number }[];
  builds: readonly { bridgeId: string; tick: number; x: number; y: number }[];
  start: { x: number; y: number; facing: number };
};

export type ReplayPlayer = {
  /** Paints the round as it stood after `tick` (clamped to the trace). */
  draw(tick: number): void;
  readonly ticks: number;
};

const BUILD_TICKS = 15;
/** "+N" pops float for this long, in round ticks. */
const POP_TICKS = 75;

const box = (bridge: BridgeSpec, n: number): { x: number; y: number; w: number; h: number; horizontal: boolean } => {
  const xs = bridge.cells.map((cell) => cell % n);
  const ys = bridge.cells.map((cell) => Math.floor(cell / n));
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = (Math.max(...xs) - minX + 1) * TILE_PX;
  const h = (Math.max(...ys) - minY + 1) * TILE_PX;
  return { x: minX * TILE_PX, y: minY * TILE_PX, w, h, horizontal: w >= h };
};

export const createReplay = (target: HTMLCanvasElement, manifest: DailyManifest, data: ReplayData, cssSize: number, dpr: number): ReplayPlayer => {
  const px = Math.max(1, Math.round(cssSize * dpr));
  target.width = px;
  target.height = px;
  target.style.width = `${cssSize}px`;
  target.style.height = `${cssSize}px`;
  const ctx = target.getContext('2d');
  // The map without its logs: the replay lays them down itself.
  const base = snapshotCanvas(manifest, px, cssSize, { hideLogs: true, showCosts: false });
  const geo = snapshotScale(manifest, px, cssSize);
  const unit = geo.unit;
  const cssPx = 1 / geo.css;
  const n = manifest.world.widthTiles;
  const picked = new Map(data.pickups.map((p) => [p.logId, p.tick]));
  const builds = data.builds.map((b) => {
    const spec = manifest.bridges.find((s) => s.id === b.bridgeId);
    const bb = spec ? box(spec, n) : null;
    return { ...b, box: bb, fromEnd: bb ? growFromEnd(bb, { x: b.x * unit, y: b.y * unit }) : false };
  });
  // Distance walked up to each tick, for the walk cycle and the log train.
  const walked = new Float32Array(data.ticks);
  for (let t = 1; t < data.ticks; t += 1) walked[t] = walked[t - 1]! + Math.hypot(data.x[t]! - data.x[t - 1]!, data.y[t]! - data.y[t - 1]!);
  const [trail, tctx] = canvas(px, px);
  let trailUpTo = -1;

  const extendTrail = (to: number): void => {
    if (to + 1 < trailUpTo) {
      tctx.setTransform(1, 0, 0, 1, 0, 0);
      tctx.clearRect(0, 0, px, px);
      trailUpTo = -1;
    }
    tctx.setTransform(geo.scale, 0, 0, geo.scale, 0, 0);
    tctx.lineCap = 'round';
    tctx.lineJoin = 'round';
    // Opaque runs of one load each, so joins never bead where they overlap.
    let t = Math.max(1, trailUpTo);
    while (t <= to) {
      const load = data.carried[t]!;
      const style = routeStyle(load);
      tctx.strokeStyle = style.color;
      tctx.lineWidth = style.width * 0.8 * cssPx;
      tctx.beginPath();
      tctx.moveTo(data.x[t - 1]! * unit, data.y[t - 1]! * unit);
      while (t <= to && data.carried[t] === load) {
        tctx.lineTo(data.x[t]! * unit, data.y[t]! * unit);
        t += 1;
      }
      tctx.stroke();
    }
    trailUpTo = Math.max(trailUpTo, to + 1);
  };

  /** Where carried log `i` rides at tick `t`: a fixed walk distance behind the beaver along its own path. */
  const trainSlot = (t: number, i: number): { x: number; y: number; angle: number } => {
    const want = walked[t]! - (TRAIN_LEAD + i * TRAIN_SPACING);
    let k = t;
    while (k > 0 && walked[k]! > want) k -= 1;
    const a = Math.max(0, k);
    const b = Math.min(t, a + 1);
    const span = walked[b]! - walked[a]!;
    const f = span > 0 ? Math.min(1, Math.max(0, (want - walked[a]!) / span)) : 0;
    const x = data.x[a]! + (data.x[b]! - data.x[a]!) * f;
    const y = data.y[a]! + (data.y[b]! - data.y[a]!) * f;
    const angle = Math.atan2(data.y[b]! - data.y[a]!, data.x[b]! - data.x[a]!);
    return { x: want < 0 ? data.start.x : x, y: want < 0 ? data.start.y : y, angle: Number.isFinite(angle) ? angle : 0 };
  };

  const draw = (at: number): void => {
    if (!ctx || data.ticks === 0) return;
    const t = Math.max(0, Math.min(data.ticks - 1, Math.floor(at)));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, px, px);
    ctx.drawImage(base, 0, 0);
    ctx.save();
    roundRect(ctx, 0, 0, px, px, px * 0.05);
    ctx.clip();
    ctx.setTransform(geo.scale, 0, 0, geo.scale, 0, 0);
    // Bridges growing from the builder's bank, then open.
    for (const b of builds) {
      if (!b.box || t < b.tick) continue;
      const length = b.box.horizontal ? b.box.w : b.box.h;
      const art = bridgeSprite(length, b.box.horizontal);
      const progress = Math.min(1, (t - b.tick + 1) / BUILD_TICKS);
      const [s0, s1] = art.span;
      const shown = (s1 - s0) * progress;
      const w = art.deck.width;
      const h = art.deck.height;
      const left = b.box.x - art.ox;
      const top = b.box.y - art.oy;
      for (const img of [art.deck, art.rail]) {
        if (!img) continue;
        if (b.box.horizontal) {
          const sx = b.fromEnd ? s1 - shown : 0;
          const sw = b.fromEnd ? w - sx : s0 + shown;
          ctx.drawImage(img, sx, 0, sw, h, left + sx, top, sw, h);
        } else {
          const sy = b.fromEnd ? s1 - shown : 0;
          const sh = b.fromEnd ? h - sy : s0 + shown;
          ctx.drawImage(img, 0, sy, w, sh, left, top + sy, w, sh);
        }
      }
    }
    // The route so far.
    extendTrail(t);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(trail, 0, 0);
    ctx.restore();
    // Logs still on the ground.
    for (const log of manifest.logs) {
      const when = picked.get(log.id);
      if (when !== undefined && when <= t) continue;
      drawLogAt(ctx, log.positionX * unit, log.positionY * unit, logAngle(log.id), geo.logScale, geo.boost);
    }
    // The log train, hopping a little as it goes.
    const carried = data.carried[t]!;
    const moving = t > 0 && walked[t]! - walked[t - 1]! > 1;
    for (let i = carried - 1; i >= 0; i -= 1) {
      const slot = trainSlot(t, i);
      const lift = moving ? Math.abs(Math.sin(walked[t]! / 300 - i * 0.85)) * 2.4 : 0;
      drawLogAt(ctx, slot.x * unit, slot.y * unit, uprightAngle(slot.angle), geo.logScale * 0.78, geo.boost, 1, lift);
    }
    // The beaver: hammering while a bridge is built, walking while it moves, idle otherwise.
    const building = builds.some((b) => t >= b.tick && t < b.tick + BUILD_TICKS);
    const pose = building ? (Math.floor(t / 4) % 2 === 0 ? 5 : 6) : moving ? Math.floor(walked[t]! / 240) % 4 : 4;
    drawBeaverAt(ctx, data.x[t]! * unit, data.y[t]! * unit, data.facing[t]!, pose, geo.beaverScale);
    // Deposits pop "+N" above where they were banked.
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${16 * cssPx}px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`;
    for (const d of data.deposits) {
      if (t < d.tick || t >= d.tick + POP_TICKS) continue;
      const age = (t - d.tick) / POP_TICKS;
      const x = d.x * unit;
      const y = d.y * unit - (26 + age * 30) * cssPx;
      ctx.globalAlpha = age < 0.7 ? 1 : 1 - (age - 0.7) / 0.3;
      ctx.lineWidth = 4 * cssPx;
      ctx.strokeStyle = '#3a2313';
      ctx.strokeText(`+${d.count}`, x, y);
      ctx.fillStyle = '#ffe08a';
      ctx.fillText(`+${d.count}`, x, y);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  };

  return { draw, ticks: data.ticks };
};
