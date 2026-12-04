import type { InputFrame } from '../../shared/contracts/api.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { createGame, stepGame } from '../../shared/game/index.ts';
import { drawMapPreview } from './map-preview.ts';

/**
 * The route thumbnail on the results screen, rebuilt from the transcript
 * with the shared engine (so it shows exactly what the verifier replays,
 * independent of how the round was rendered).
 */

export type RouteTrace = {
  /** Beaver positions (world units), one per input sample. */
  points: { x: number; y: number }[];
  deposits: { x: number; y: number; count: number }[];
  builds: { x: number; y: number }[];
  openBridges: Set<string>;
};

export const traceRoute = (manifest: DailyManifest, frames: readonly InputFrame[]): RouteTrace => {
  const game = createGame(manifest);
  const per = game.context.rules.ticksPerSample;
  const trace: RouteTrace = { points: [], deposits: [], builds: [], openBridges: new Set() };
  const ticks = Math.min(frames.length * per, game.context.rules.durationTicks);
  for (let tick = 0; tick < ticks; tick += 1) {
    const frame = tick % per === 0 ? frames[tick / per] : null;
    const events = stepGame(game, frame ?? null);
    const { playerX: x, playerY: y } = game.state;
    if (tick % per === 0) trace.points.push({ x, y });
    for (const event of events) {
      if (event.type === 'deposit') trace.deposits.push({ x, y, count: event.count });
      if (event.type === 'buildStart') trace.builds.push({ x, y });
      if (event.type === 'bridgeOpen') trace.openBridges.add(event.bridgeId);
    }
  }
  return trace;
};

/** Map plus route: a cream line with a dark edge, a start dot, the end beaver and deposit pins. */
export const drawRoute = (canvas: HTMLCanvasElement, manifest: DailyManifest, trace: RouteTrace, cssSize: number): void => {
  drawMapPreview(canvas, manifest, cssSize, {
    showCosts: cssSize >= 160,
    openBridges: trace.openBridges,
    // Drawn over the flat picture and again over the diorama when it arrives.
    overlay: (ctx, scale) => paintRoute(ctx, canvas.width, scale, trace),
  });
};

const paintRoute = (ctx: CanvasRenderingContext2D, width: number, scale: number, trace: RouteTrace): void => {
  if (trace.points.length === 0) return;
  const px = (p: { x: number; y: number }): [number, number] => [p.x * scale, p.y * scale];
  const unit = width / 220;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const path = (): void => {
    ctx.beginPath();
    trace.points.forEach((p, i) => {
      const [x, y] = px(p);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
  };
  path();
  ctx.strokeStyle = 'rgba(43, 26, 14, 0.75)';
  ctx.lineWidth = unit * 3.2;
  ctx.stroke();
  path();
  ctx.strokeStyle = '#fff3c4';
  ctx.lineWidth = unit * 1.6;
  ctx.stroke();
  const dot = (x: number, y: number, r: number, fill: string): void => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = unit;
    ctx.strokeStyle = '#2b1a0e';
    ctx.stroke();
  };
  const [sx, sy] = px(trace.points[0]!);
  dot(sx, sy, unit * 2.4, '#fff6e3');
  for (const d of trace.deposits) {
    const [x, y] = px(d);
    dot(x, y, unit * 3, '#f6b94f');
  }
  const [ex, ey] = px(trace.points[trace.points.length - 1]!);
  dot(ex, ey, unit * 3.4, '#8a5a32');
  ctx.restore();
};
