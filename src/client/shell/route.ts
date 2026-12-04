import type { InputFrame } from '../../shared/contracts/api.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { createGame, stepGame } from '../../shared/game/index.ts';
import { drawMapPreview } from './map-preview.ts';

/**
 * The route on the results screen, rebuilt from the transcript with the
 * shared engine (so it shows exactly what the verifier replays, independent
 * of how the round was rendered). The same trace drives the static route
 * map, the stats and the Watch replay animation, for practice and verified
 * rounds alike; nothing here asks the server.
 */

export type RouteTrace = {
  /** Beaver positions (world units), one per input sample. */
  points: { x: number; y: number }[];
  deposits: { x: number; y: number; count: number; tick: number }[];
  builds: { x: number; y: number; tick: number; bridgeId: string }[];
  openBridges: Set<string>;
  opens: { bridgeId: string; tick: number }[];
  pickups: { logId: string; tick: number }[];
  /** Ticks simulated (1,800 for a full round). */
  ticks: number;
  /** Per tick, after it ran: position (world units), logs carried, facing and banked score. */
  x: Float32Array;
  y: Float32Array;
  carried: Uint8Array;
  facing: Uint16Array;
  score: Uint16Array;
  start: { x: number; y: number; facing: number };
  /** Logs still carried when the round stopped. */
  carriedAtEnd: number;
};

export const traceRoute = (manifest: DailyManifest, frames: readonly InputFrame[]): RouteTrace => {
  const game = createGame(manifest);
  const per = game.context.rules.ticksPerSample;
  const ticks = Math.min(frames.length * per, game.context.rules.durationTicks);
  const trace: RouteTrace = {
    points: [],
    deposits: [],
    builds: [],
    openBridges: new Set(),
    opens: [],
    pickups: [],
    ticks,
    x: new Float32Array(ticks),
    y: new Float32Array(ticks),
    carried: new Uint8Array(ticks),
    facing: new Uint16Array(ticks),
    score: new Uint16Array(ticks),
    start: { x: game.state.playerX, y: game.state.playerY, facing: game.state.facing },
    carriedAtEnd: 0,
  };
  for (let tick = 0; tick < ticks; tick += 1) {
    const frame = tick % per === 0 ? frames[tick / per] : null;
    const events = stepGame(game, frame ?? null);
    const { playerX: x, playerY: y } = game.state;
    if (tick % per === 0) trace.points.push({ x, y });
    trace.x[tick] = x;
    trace.y[tick] = y;
    trace.carried[tick] = game.state.carried.length;
    trace.facing[tick] = game.state.facing;
    trace.score[tick] = game.state.score;
    for (const event of events) {
      if (event.type === 'deposit') trace.deposits.push({ x, y, count: event.count, tick });
      if (event.type === 'buildStart') trace.builds.push({ x, y, tick, bridgeId: event.bridgeId });
      if (event.type === 'bridgeOpen') {
        trace.openBridges.add(event.bridgeId);
        trace.opens.push({ bridgeId: event.bridgeId, tick });
      }
      if (event.type === 'pickup') trace.pickups.push({ logId: event.logId, tick });
    }
  }
  trace.carriedAtEnd = game.state.carried.length;
  return trace;
};

/** Logs the beaver picked up (drawn faded on the route map). */
export const pickedLogs = (trace: RouteTrace): Set<string> => new Set(trace.pickups.map((p) => p.logId));

/** The route in the shape the diorama painter draws: samples with the load carried, markers and the finish. */
export const routeArt = (trace: RouteTrace) => {
  const per = trace.ticks > 0 ? Math.max(1, Math.round(trace.ticks / Math.max(1, trace.points.length))) : 3;
  const samples: { x: number; y: number; carried: number }[] = [{ x: trace.start.x, y: trace.start.y, carried: 0 }];
  for (let i = 0; i < trace.ticks; i += per) samples.push({ x: trace.x[i]!, y: trace.y[i]!, carried: trace.carried[i]! });
  const last = trace.ticks - 1;
  return {
    samples,
    deposits: trace.deposits.map((d) => ({ x: d.x, y: d.y, count: d.count })),
    builds: trace.builds.map((b) => ({ x: b.x, y: b.y })),
    start: { x: trace.start.x, y: trace.start.y },
    finish: last >= 0 ? { x: trace.x[last]!, y: trace.y[last]!, facing: trace.facing[last]! } : { x: trace.start.x, y: trace.start.y, facing: trace.start.facing },
  };
};

/**
 * Map plus route: the diorama of the played map with picked-up logs faded,
 * built bridges built, the route coloured by the load carried, deposit and
 * build markers, the start flag and the beaver where the round ended. The
 * instant flat picture gets a simple line until the diorama arrives.
 */
export const drawRoute = (canvas: HTMLCanvasElement, manifest: DailyManifest, trace: RouteTrace, cssSize: number): void => {
  drawMapPreview(canvas, manifest, cssSize, {
    showCosts: cssSize >= 160,
    openBridges: trace.openBridges,
    fadedLogs: pickedLogs(trace),
    route: routeArt(trace),
    // The flat picture's route; the diorama paints its own.
    overlay: (ctx, scale, rich) => {
      if (!rich) paintFlatRoute(ctx, canvas.width, scale, trace);
    },
  });
};

const paintFlatRoute = (ctx: CanvasRenderingContext2D, width: number, scale: number, trace: RouteTrace): void => {
  if (trace.points.length === 0) return;
  const px = (p: { x: number; y: number }): [number, number] => [p.x * scale, p.y * scale];
  const unit = width / 300;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  trace.points.forEach((p, i) => {
    const [x, y] = px(p);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = 'rgba(43, 26, 14, 0.5)';
  ctx.lineWidth = unit * 2.4;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 243, 196, 0.9)';
  ctx.lineWidth = unit * 1.2;
  ctx.stroke();
  ctx.restore();
};
