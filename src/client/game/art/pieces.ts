import { canvas, ellipse, linear, P, rng, roundRect, shadedEllipse, softShadow, TILE_PX } from './core.ts';

/**
 * Small pieces: logs as shaded cylinders, the shared soft shadow, bridge
 * stakes, cost badges and bridge decks with thickness, posts and rails.
 */

// ------------------------------------------------------------------ logs

/** Log texture: a cylinder lying east-west, cut face on the east end. */
export const LOG = { res: 2, w: 46, h: 24 } as const;

export const paintLog = (): HTMLCanvasElement => {
  const { res, w, h } = LOG;
  const [c, ctx] = canvas(w * res, h * res);
  ctx.scale(res, res);
  const cy = h / 2;
  const r = 7;
  const x0 = 4;
  const x1 = 37;
  const rand = rng(0x1065);
  const body = new Path2D();
  body.moveTo(x1, cy - r);
  body.lineTo(x0 + 3, cy - r);
  body.bezierCurveTo(x0 - 1.5, cy - r, x0 - 1.5, cy + r, x0 + 3, cy + r);
  body.lineTo(x1, cy + r);
  body.closePath();
  // Outline, then bark shaded across the cross-section: lit top, dark underside.
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = P.ink;
  ctx.stroke(body);
  ctx.beginPath();
  ctx.ellipse(x1, cy, 4.2, r, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = linear(ctx, 0, cy - r, 0, cy + r, [
    [0, '#c98a4e'],
    [0.28, '#b06f35'],
    [0.6, '#8a4f22'],
    [1, '#4a2710'],
  ]);
  ctx.fill(body);
  ctx.save();
  ctx.clip(body);
  // Bark: broken furrows along the length, lighter ridges on the lit side.
  ctx.lineCap = 'round';
  for (let i = 0; i < 9; i += 1) {
    const y = cy - r + 1.6 + i * 1.45;
    let x = x0 + 1 + rand() * 4;
    while (x < x1 - 2) {
      const len = 4 + rand() * 9;
      ctx.strokeStyle = y < cy - 2 ? 'rgba(70, 36, 12, 0.45)' : 'rgba(40, 18, 6, 0.55)';
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.moveTo(x, y + (rand() - 0.5) * 0.6);
      ctx.lineTo(Math.min(x1 - 1, x + len), y + (rand() - 0.5) * 0.6);
      ctx.stroke();
      x += len + 1.5 + rand() * 3;
    }
  }
  ctx.strokeStyle = 'rgba(255, 214, 150, 0.55)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x0 + 3, cy - r + 1.6);
  ctx.lineTo(x1 - 1, cy - r + 1.6);
  ctx.stroke();
  // A knot.
  ellipse(ctx, 17, cy + 1.5, 2.2, 1.6, '#5a3014');
  ellipse(ctx, 16.6, cy + 1.1, 1.1, 0.8, '#a8703c');
  ctx.restore();
  // The cut face: bark rim, light sapwood, growth rings and pith.
  ellipse(ctx, x1, cy, 4.2, r, '#5a3014');
  ellipse(ctx, x1 + 0.3, cy, 3.4, r - 1, '#f0c48a');
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(x1 + 0.3, cy, 3.4, r - 1, 0, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = linear(ctx, x1 - 3, cy - r, x1 + 4, cy + r, [
    [0, 'rgba(255, 240, 200, 0.5)'],
    [1, 'rgba(150, 90, 40, 0.35)'],
  ]);
  ctx.fillRect(x1 - 4, cy - r, 9, r * 2);
  ctx.restore();
  ctx.strokeStyle = P.endGrainDark;
  ctx.lineWidth = 0.7;
  for (const k of [0.68, 0.4]) {
    ctx.beginPath();
    ctx.ellipse(x1 + 0.4, cy + 0.3, 3.4 * k, (r - 1) * k, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ellipse(ctx, x1 + 0.5, cy + 0.4, 0.8, 1.2, '#8a5a32');
  return c;
};

/** A soft round shadow, scaled per use (beaver, logs, flyers). */
export const paintShadow = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(64, 32);
  softShadow(ctx, 32, 16, 30, 14, 0.62, 0, 0.7);
  return c;
};

// ------------------------------------------------------------------ stakes and badges

/** Anchor stake texture: a post with a rope ring and its shadow; ground point near the bottom. */
export const STAKE = { res: 2, w: 26, h: 36, ox: 9, oy: 31 } as const;

export const paintStake = (): HTMLCanvasElement => {
  const { res, w, h, ox, oy } = STAKE;
  const [c, ctx] = canvas(w * res, h * res);
  ctx.scale(res, res);
  ctx.translate(ox, oy);
  // Shadow falls down and to the right, longer than the post is wide.
  ctx.save();
  ctx.transform(1, 0, 0.9, 0.45, 0, 0);
  softShadow(ctx, -6, -13, 5.5, 15, 0.4, 0, 0.6);
  ctx.restore();
  ellipse(ctx, 0.5, 0, 6.5, 2.4, 'rgba(20, 26, 20, 0.4)');
  const top = -22;
  roundRect(ctx, -4.5, top, 9, -top + 1, [2, 2, 3, 3]);
  ctx.lineWidth = 2;
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  ctx.fillStyle = linear(ctx, -4.5, 0, 4.5, 0, [
    [0, '#c18a55'],
    [0.5, '#8a5a32'],
    [1, '#4f3019'],
  ]);
  ctx.fill();
  ellipse(ctx, 0, top + 0.4, 4.4, 1.9, P.ink);
  ellipse(ctx, 0, top + 0.4, 3.5, 1.3, P.endGrain);
  // Rope wrapped twice.
  for (const y of [top + 7, top + 10.5]) {
    ctx.strokeStyle = P.ink;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(-5, y);
    ctx.quadraticCurveTo(0, y + 2.2, 5, y);
    ctx.stroke();
    ctx.strokeStyle = '#ecd8a8';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  return c;
};

/** The cost badge: a cream coin with a visible edge, a log and the number (never colour alone). */
export const paintBadge = (cost: number): HTMLCanvasElement => {
  const [c, ctx] = canvas(68, 72);
  const x = 33;
  const y = 31;
  softShadow(ctx, x + 4, y + 10, 26, 24, 0.4);
  // The coin's edge (thickness) below its face.
  ellipse(ctx, x, y + 5, 27, 27, P.woodDeep);
  ellipse(ctx, x, y + 4, 24.5, 24.5, '#d9c49a');
  ctx.beginPath();
  ctx.arc(x, y, 25, 0, Math.PI * 2);
  ctx.fillStyle = P.woodDeep;
  ctx.fill();
  shadedEllipse(ctx, x, y, 23, 23, 0, { light: '#ffffff', base: P.cream, dark: '#e9d7b0' }, 0.45);
  // A little log on the coin.
  roundRect(ctx, 12, 38, 22, 9, 4.5);
  ctx.fillStyle = linear(ctx, 0, 38, 0, 47, [
    [0, '#c98a4e'],
    [1, '#6b3a17'],
  ]);
  ctx.fill();
  ctx.strokeStyle = P.woodDeep;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ellipse(ctx, 32, 42.5, 3, 4.5, P.endGrain);
  ctx.fillStyle = P.ink;
  ctx.font = '800 30px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(cost), 37, 24);
  return c;
};

/** Rope segment textures (`@2x`): dark outline capsule + cream inner strand, pooled along the drag sag curve. */
export const ROPE = { res: 2, w: 20, h: 8 } as const;

const paintRope = (width: number, color: string): HTMLCanvasElement => {
  const { res, w, h } = ROPE;
  const [c, ctx] = canvas(w * res, h * res);
  ctx.scale(res, res);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(3.5, h / 2);
  ctx.lineTo(w - 3.5, h / 2);
  ctx.stroke();
  return c;
};

export const paintRopeEdge = (): HTMLCanvasElement => paintRope(5.5, '#3a2313');
export const paintRopeCore = (): HTMLCanvasElement => paintRope(2.6, '#ecd8a8');

// ------------------------------------------------------------------ bridges

/** Bridge deck geometry (texture px): margins around the box and the span inside the canvas. */
export const BRIDGE = { over: 12, pad: 16, side: 14, post: 11 } as const;

export type BridgeArt = {
  deck: HTMLCanvasElement;
  /** The front (south) rail of an east-west bridge, y-sorted so the beaver walks behind it. */
  rail: HTMLCanvasElement | null;
  /** Where the bridge box's top-left corner sits in the canvas. */
  ox: number;
  oy: number;
  /** The span along the crossing, in canvas px (start and end). */
  span: [number, number];
};

const PLANK = ['#c38c55', '#b47c46', '#cc9860', '#ad7440'];

/** A shadow-only fill: draws `shape`'s blurred shadow offset by (dx, dy) without the shape itself. */
const castShadow = (ctx: CanvasRenderingContext2D, dx: number, dy: number, blur: number, alpha: number, shape: (ctx: CanvasRenderingContext2D) => void): void => {
  const far = 4000;
  ctx.save();
  ctx.shadowColor = `rgba(8, 30, 44, ${alpha})`;
  ctx.shadowBlur = blur;
  ctx.shadowOffsetX = far + dx;
  ctx.shadowOffsetY = dy;
  ctx.translate(-far, 0);
  ctx.fillStyle = '#000';
  shape(ctx);
  ctx.restore();
};

const post = (ctx: CanvasRenderingContext2D, x: number, base: number, height: number, width = 5): void => {
  roundRect(ctx, x - width / 2, base - height, width, height, 1.2);
  ctx.fillStyle = linear(ctx, x - width / 2, 0, x + width / 2, 0, [
    [0, '#b07a45'],
    [1, '#4a2c16'],
  ]);
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = P.ink;
  ctx.stroke();
  ellipse(ctx, x, base - height + 0.5, width / 2, 1.3, P.endGrain);
};

/** A rail log between two points, lit along its upper edge. */
const railLog = (ctx: CanvasRenderingContext2D, ax: number, ay: number, bx: number, by: number): void => {
  ctx.lineCap = 'round';
  ctx.strokeStyle = P.ink;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.strokeStyle = '#8a5a32';
  ctx.lineWidth = 3.8;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 210, 150, 0.6)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  const horizontal = Math.abs(bx - ax) > Math.abs(by - ay);
  ctx.moveTo(ax + (horizontal ? 0 : -1), ay + (horizontal ? -1 : 0));
  ctx.lineTo(bx + (horizontal ? 0 : -1), by + (horizontal ? -1 : 0));
  ctx.stroke();
};

const pile = (ctx: CanvasRenderingContext2D, x: number, top: number, depth: number): void => {
  roundRect(ctx, x - 3.5, top, 7, depth, [0, 0, 2, 2]);
  ctx.fillStyle = linear(ctx, x - 3.5, 0, x + 3.5, 0, [
    [0, '#7a5030'],
    [1, '#2e1c0e'],
  ]);
  ctx.fill();
  ctx.strokeStyle = P.ink;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(220, 245, 250, 0.75)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.ellipse(x, top + depth - 0.5, 6, 1.8, 0, 0, Math.PI * 2);
  ctx.stroke();
};

/**
 * A bridge deck of `length` px across water. East-west decks run planks
 * north-south with a visible front edge, posts and two rails (the front
 * rail on its own canvas); north-south decks run planks east-west with
 * rails along both sides. Both cast a soft shadow onto the water to the
 * lower right.
 */
export const paintBridge = (length: number, horizontal: boolean): BridgeArt => {
  const T = TILE_PX;
  const { over, pad, side, post: postH } = BRIDGE;
  const rand = rng(0xb41d + length);
  if (horizontal) {
    const w = length + over * 2;
    const h = T + pad * 2;
    const [deck, ctx] = canvas(w, h);
    const [railCanvas, rctx] = canvas(w, h);
    ctx.translate(0, pad);
    rctx.translate(0, pad);
    const top = 11;
    const bottom = T - 11;
    const x0 = over - 6;
    const x1 = over + length + 6;
    castShadow(ctx, 7, 10, 7, 0.5, (c) => c.fillRect(x0 + 4, top, x1 - x0 - 8, bottom - top + 4));
    // Piles under the front edge, standing in the water.
    const piles = [over + 4, over + length - 4];
    if (length >= T * 3) piles.push(over + length / 2);
    for (const x of piles) pile(ctx, x, bottom + 4, 9);
    // Front face: the deck's thickness, darker, with plank ends.
    roundRect(ctx, x0, bottom - 1, x1 - x0, 6, [0, 0, 2, 2]);
    ctx.fillStyle = '#5a3a1f';
    ctx.fill();
    ctx.strokeStyle = P.ink;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    // Planks across the walkway.
    const plankW = 8.5;
    for (let x = x0, k = 0; x < x1 - 2; x += plankW + 1.4, k += 1) {
      const pw = Math.min(plankW, x1 - x);
      const jitter = (rand() - 0.5) * 1.6;
      roundRect(ctx, x, top + jitter, pw, bottom - top - jitter, 1.5);
      ctx.fillStyle = PLANK[k % PLANK.length]!;
      ctx.fill();
      ctx.strokeStyle = P.ink;
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.fillStyle = 'rgba(255, 228, 180, 0.4)';
      ctx.fillRect(x + 0.8, top + jitter + 1, 1.3, bottom - top - jitter - 2);
      ctx.fillStyle = 'rgba(40, 20, 6, 0.28)';
      ctx.fillRect(x + pw - 2, top + jitter + 1, 1.2, bottom - top - jitter - 2);
      ctx.strokeStyle = 'rgba(90, 50, 20, 0.35)';
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      ctx.moveTo(x + pw * 0.55, top + 6);
      ctx.lineTo(x + pw * 0.5, bottom - 6);
      ctx.stroke();
      ellipse(ctx, x + pw / 2, top + 4, 0.8, 0.8, '#3a2313');
      ellipse(ctx, x + pw / 2, bottom - 4, 0.8, 0.8, '#3a2313');
      // Plank ends on the front face.
      ctx.fillStyle = 'rgba(255, 220, 170, 0.18)';
      ctx.fillRect(x + 0.5, bottom, pw - 1, 4);
    }
    // Back (north) rail: posts rising from the deck edge, a log along their tops.
    const posts: number[] = [];
    const count = Math.max(2, Math.round(length / 26) + 1);
    for (let i = 0; i < count; i += 1) posts.push(over + 2 + ((length - 4) * i) / (count - 1));
    for (const x of posts) post(ctx, x, top + 3, postH + 3);
    railLog(ctx, over - 4, top - postH + 1, over + length + 4, top - postH + 1);
    // Front rail on its own canvas.
    castShadow(rctx, 5, 8, 4, 0.35, (c) => c.fillRect(over, bottom - postH - 2, length, 4));
    for (const x of posts) post(rctx, x, bottom + 1, postH + 2);
    railLog(rctx, over - 4, bottom - postH, over + length + 4, bottom - postH);
    return { deck, rail: railCanvas, ox: over, oy: pad, span: [over, over + length] };
  }
  const w = T + side * 2;
  const h = length + over * 2 + pad;
  const [deck, ctx] = canvas(w, h);
  ctx.translate(side, pad);
  const left = 10;
  const right = T - 10;
  const y0 = over - 6;
  const y1 = over + length + 6;
  castShadow(ctx, 8, 8, 7, 0.5, (c) => c.fillRect(left, y0 + 4, right - left, y1 - y0 - 4));
  // Piles at the downstream (front) end.
  for (const x of [left + 3, right - 3]) pile(ctx, x, y1 + 2, 8);
  // Side beams carry the planks.
  for (const x of [left - 2, right - 3]) {
    roundRect(ctx, x, y0, 5, y1 - y0 + 4, 1.5);
    ctx.fillStyle = '#5a3a1f';
    ctx.fill();
    ctx.strokeStyle = P.ink;
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }
  const plankH = 8.5;
  for (let y = y0, k = 0; y < y1 - 2; y += plankH + 1.4, k += 1) {
    const ph = Math.min(plankH, y1 - y);
    const jitter = (rand() - 0.5) * 1.6;
    // Each plank shows a sliver of its front edge below its top face.
    roundRect(ctx, left + jitter, y + 1.6, right - left - jitter, ph, 1.5);
    ctx.fillStyle = '#5a3a1f';
    ctx.fill();
    roundRect(ctx, left + jitter, y, right - left - jitter, ph - 0.4, 1.5);
    ctx.fillStyle = PLANK[k % PLANK.length]!;
    ctx.fill();
    ctx.strokeStyle = P.ink;
    ctx.lineWidth = 1.1;
    ctx.stroke();
    ctx.fillStyle = 'rgba(255, 228, 180, 0.4)';
    ctx.fillRect(left + jitter + 1, y + 0.8, right - left - jitter - 2, 1.2);
    ellipse(ctx, left + 5, y + ph / 2, 0.8, 0.8, '#3a2313');
    ellipse(ctx, right - 5, y + ph / 2, 0.8, 0.8, '#3a2313');
  }
  // Rails along both sides: posts rise up the screen, logs along their tops.
  const count = Math.max(2, Math.round(length / 26) + 1);
  for (const x of [left - 0.5, right - 0.5]) {
    for (let i = 0; i < count; i += 1) {
      const y = over + 2 + ((length - 4) * i) / (count - 1);
      post(ctx, x, y + 2, postH + 2);
    }
    railLog(ctx, x, over - 4 - postH, x, over + length + 2 - postH);
  }
  return { deck, rail: null, ox: side, oy: over + pad, span: [pad + over, pad + over + length] };
};
