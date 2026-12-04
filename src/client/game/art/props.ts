import { canvas, ellipse, linear, P, rng, shadedEllipse, softShadow, type Tones } from './core.ts';

/**
 * Tall props in 3/4 view, each standing on a ground point so the scene can
 * y-sort it against the beaver: round trees (a trunk under layered canopy
 * lobes), pines (stacked skirts), boulders (a lit top face over a darker
 * side) and the lodge (a dome of sticks and mud with a glowing door). Cast
 * shadows are baked into the terrain; only the contact shade travels with
 * the sprite.
 */

export type PropSprite = {
  canvas: HTMLCanvasElement;
  /** Ground point in texture pixels. */
  ox: number;
  oy: number;
  /** Texture pixels per world pixel. */
  res: number;
  /** Visual extent around the ground point, in world px at scale 1 (for occlusion fading). */
  bounds: { left: number; top: number; right: number; bottom: number };
};

const prop = (w: number, h: number, ox: number, oy: number, res: number, paint: (ctx: CanvasRenderingContext2D) => void): PropSprite => {
  const [c, ctx] = canvas(w * res, h * res);
  ctx.scale(res, res);
  ctx.translate(ox, oy);
  paint(ctx);
  return { canvas: c, ox: ox * res, oy: oy * res, res, bounds: { left: -ox, top: -oy, right: w - ox, bottom: h - oy } };
};

const LEAF: Tones = { light: '#9ccc66', base: '#3f7642', dark: '#1d3a26' };
const LEAF_EDGE = '#15281a';
const BARK: Tones = { light: '#b07a4a', base: '#6b4428', dark: '#33200f' };

/** A short trunk with a root flare, lit from the left. */
const trunk = (ctx: CanvasRenderingContext2D, top: number, halfTop: number, halfBase: number): void => {
  ctx.beginPath();
  ctx.moveTo(-halfBase - 2.5, 0);
  ctx.quadraticCurveTo(-halfBase, -2, -halfTop, top * 0.4);
  ctx.lineTo(-halfTop, top);
  ctx.lineTo(halfTop, top);
  ctx.lineTo(halfTop, top * 0.4);
  ctx.quadraticCurveTo(halfBase, -2, halfBase + 3, 0);
  ctx.quadraticCurveTo(0, 2.6, -halfBase - 2.5, 0);
  ctx.closePath();
  ctx.fillStyle = linear(ctx, -halfBase, 0, halfBase, 0, [
    [0, BARK.light],
    [0.45, BARK.base],
    [1, BARK.dark],
  ]);
  ctx.fill();
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = LEAF_EDGE;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(30, 16, 6, 0.45)';
  ctx.lineWidth = 0.8;
  for (const x of [-halfTop * 0.3, halfTop * 0.45]) {
    ctx.beginPath();
    ctx.moveTo(x, top * 0.15);
    ctx.lineTo(x + 0.6, top * 0.85);
    ctx.stroke();
  }
};

/** A round broadleaf tree: lobes painted back to front, leaf dabs in the light, shade underneath. */
export const paintTree = (variant: number): PropSprite =>
  prop(96, 104, 48, 94, 1.5, (ctx) => {
    const rand = rng(0x51a7 + variant * 977);
    ellipse(ctx, 1.5, 0.5, 11, 3.6, 'rgba(20, 30, 20, 0.35)');
    trunk(ctx, -30, 4, 5.5);
    const cy = -44;
    const R = 34;
    const lobes: { x: number; y: number; r: number }[] = [];
    const ring = 7 + (variant % 2);
    for (let i = 0; i < ring; i += 1) {
      const a = (i / ring) * Math.PI * 2 + rand() * 0.4 + variant;
      const d = R * (0.5 + rand() * 0.12);
      lobes.push({ x: Math.cos(a) * d * 1.05, y: cy + Math.sin(a) * d * 0.88, r: R * (0.42 + rand() * 0.1) });
    }
    lobes.push({ x: -2, y: cy - 3, r: R * 0.62 });
    lobes.sort((a, b) => a.y - b.y);
    // Silhouette outline first; fills then cover the inner edges.
    ctx.strokeStyle = LEAF_EDGE;
    ctx.lineWidth = 2.6;
    for (const l of lobes) {
      ctx.beginPath();
      ctx.arc(l.x, l.y, l.r, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (const l of lobes) shadedEllipse(ctx, l.x, l.y, l.r, l.r * 0.94, 0, LEAF, 0.5);
    // Leaf dabs: bright toward the light, dark in the lower right.
    ctx.save();
    ctx.beginPath();
    for (const l of lobes) {
      ctx.moveTo(l.x + l.r, l.y);
      ctx.arc(l.x, l.y, l.r, 0, Math.PI * 2);
    }
    ctx.clip();
    for (let i = 0; i < 46; i += 1) {
      const a = rand() * Math.PI * 2;
      const d = rand() * R;
      const x = Math.cos(a) * d;
      const y = cy + Math.sin(a) * d * 0.9;
      const lit = -0.56 * x - 0.83 * (y - cy) + (rand() - 0.5) * 8;
      if (lit > 6) ellipse(ctx, x, y, 2.6, 1.9, `rgba(196, 226, 120, ${0.35 + rand() * 0.3})`, -0.5);
      else if (lit < -8) ellipse(ctx, x, y, 2.8, 2, `rgba(14, 36, 22, ${0.3 + rand() * 0.25})`, -0.5);
    }
    // Shade gathering under the canopy where it meets the trunk.
    ctx.fillStyle = linear(ctx, 0, cy, 0, cy + R, [
      [0, 'rgba(12, 30, 18, 0)'],
      [1, 'rgba(12, 30, 18, 0.45)'],
    ]);
    ctx.fillRect(-R - 6, cy, R * 2 + 12, R + 4);
    ctx.restore();
  });

const PINE: Tones = { light: '#6fa864', base: '#2d5e40', dark: '#163222' };

/** A pine: four scalloped skirts stacked bottom to top, each lit on its left side. */
export const paintPine = (variant: number): PropSprite =>
  prop(72, 124, 36, 114, 1.5, (ctx) => {
    const rand = rng(0x9e37 + variant * 613);
    ellipse(ctx, 1.5, 0.5, 9, 3.2, 'rgba(20, 30, 20, 0.35)');
    trunk(ctx, -16, 3.2, 4.5);
    const tiers = 4;
    for (let i = 0; i < tiers; i += 1) {
      const base = -10 - i * (21 + variant * 1.5);
      const half = 30 - i * 6.6 + rand() * 2;
      const height = 34 - i * 2.5;
      const apex = base - height;
      const path = (dx: number, dy: number): Path2D => {
        const p = new Path2D();
        p.moveTo(dx, apex + dy);
        p.quadraticCurveTo(-half * 0.45 + dx, apex + height * 0.55 + dy, -half + dx, base + dy);
        const scallops = 4;
        for (let k = 0; k < scallops; k += 1) {
          const x0 = -half + (k * 2 * half) / scallops;
          const x1 = -half + ((k + 1) * 2 * half) / scallops;
          p.quadraticCurveTo((x0 + x1) / 2 + dx, base + 5 + dy, x1 + dx, base + dy);
        }
        p.quadraticCurveTo(half * 0.45 + dx, apex + height * 0.55 + dy, dx, apex + dy);
        p.closePath();
        return p;
      };
      const shape = path(0, 0);
      if (i > 0) {
        // The skirt above shades the one below it.
        ctx.fillStyle = 'rgba(8, 24, 14, 0.4)';
        ctx.fill(path(1.5, 3.5));
      }
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = LEAF_EDGE;
      ctx.stroke(shape);
      ctx.fillStyle = linear(ctx, -half, apex, half, base, [
        [0, PINE.light],
        [0.45, PINE.base],
        [1, PINE.dark],
      ]);
      ctx.fill(shape);
      ctx.save();
      ctx.clip(shape);
      ctx.strokeStyle = 'rgba(170, 214, 120, 0.5)';
      ctx.lineWidth = 1.4;
      for (let k = 0; k < 5; k += 1) {
        const t = 0.25 + k * 0.15;
        ctx.beginPath();
        ctx.moveTo(-half * t * 0.9, apex + height * t);
        ctx.lineTo(-half * t * 0.35, apex + height * t + 4);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(6, 20, 12, 0.35)';
      for (let k = 0; k < 4; k += 1) {
        const t = 0.35 + k * 0.17;
        ctx.beginPath();
        ctx.moveTo(half * t * 0.85, apex + height * t);
        ctx.lineTo(half * t * 0.3, apex + height * t + 4);
        ctx.stroke();
      }
      ctx.restore();
    }
  });

const ROCK_TOP: Tones = { light: '#e4e1d2', base: '#a9a89b', dark: '#7a7b71' };

/** A boulder: a darker side face under a lit, mossy top face. */
export const paintRock = (variant: number): PropSprite =>
  prop(58, 48, 29, 40, 1.5, (ctx) => {
    const rand = rng(0x70c4 + variant * 331);
    const rx = 20 + variant * 1.5;
    const ry = 11;
    const h = 11 + variant * 1.5;
    const cy = -13 - h * 0.4;
    const pts: { x: number; y: number }[] = [];
    const count = 11;
    for (let i = 0; i < count; i += 1) {
      const a = (i / count) * Math.PI * 2;
      const k = 0.84 + rand() * 0.22;
      pts.push({ x: Math.cos(a) * rx * k, y: cy + Math.sin(a) * ry * k });
    }
    const smooth = (points: { x: number; y: number }[]): Path2D => {
      const p = new Path2D();
      const mid = (a: { x: number; y: number }, b: { x: number; y: number }) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      const start = mid(points[points.length - 1]!, points[0]!);
      p.moveTo(start.x, start.y);
      points.forEach((pt, i) => {
        const m = mid(pt, points[(i + 1) % points.length]!);
        p.quadraticCurveTo(pt.x, pt.y, m.x, m.y);
      });
      p.closePath();
      return p;
    };
    // The body: the top outline, with its front half dropped by the rock's height.
    const body = pts.map((pt) => ({ x: pt.x * 1.03, y: pt.y > cy ? pt.y + h : pt.y + Math.max(0, (pt.y - cy + ry) / (2 * ry)) * 2 }));
    const bodyPath = smooth(body);
    const topPath = smooth(pts);
    ellipse(ctx, 2, -1, rx * 1.05, 5, 'rgba(20, 26, 20, 0.4)');
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = '#2f302b';
    ctx.stroke(bodyPath);
    ctx.fillStyle = linear(ctx, -rx, 0, rx, 0, [
      [0, '#8d8d82'],
      [0.5, P.rockDark],
      [1, P.rockDeep],
    ]);
    ctx.fill(bodyPath);
    ctx.save();
    ctx.clip(bodyPath);
    ctx.fillStyle = linear(ctx, 0, cy + ry, 0, cy + ry + h, [
      [0, 'rgba(0, 0, 0, 0)'],
      [1, 'rgba(20, 22, 18, 0.35)'],
    ]);
    ctx.fillRect(-rx - 4, cy, rx * 2 + 8, ry + h + 6);
    ctx.restore();
    ctx.save();
    ctx.clip(topPath);
    shadedEllipse(ctx, 0, cy, rx * 1.05, ry * 1.1, 0, ROCK_TOP, 0.55);
    // Moss on the sunny side, and a crack.
    if (variant !== 1) {
      ellipse(ctx, -rx * 0.35, cy - ry * 0.25, rx * 0.32, ry * 0.32, 'rgba(120, 150, 70, 0.75)', -0.3);
      ellipse(ctx, -rx * 0.42, cy - ry * 0.35, rx * 0.16, ry * 0.16, 'rgba(170, 196, 98, 0.8)', -0.3);
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(255, 250, 230, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(0, cy, rx * 0.92, ry * 0.92, 0, Math.PI * 0.95, Math.PI * 1.6);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(30, 30, 26, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(rx * 0.25, cy + ry * 0.7);
    ctx.lineTo(rx * 0.35, cy + ry + h * 0.4);
    ctx.lineTo(rx * 0.22, cy + ry + h * 0.75);
    ctx.stroke();
  });

// ------------------------------------------------------------------ lodge

/** The lodge texture: a 3/4 dome, anchored at its door sill. */
export const LODGE = {
  res: 2,
  w: 150,
  h: 128,
  /** Door sill (ground point) in design units. */
  ox: 75,
  oy: 114,
  /** Chimney mouth relative to the ground point, design units. */
  chimney: { x: 30, y: -96 },
  /** Dome radii (design units) for the baked ground shadow. */
  rx: 62,
  height: 80,
} as const;

const MUD: Tones = { light: '#a98258', base: '#6f5034', dark: '#34241a' };

export const paintLodge = (): PropSprite =>
  prop(LODGE.w, LODGE.h, LODGE.ox, LODGE.oy, LODGE.res, (ctx) => {
    const rand = rng(0x10d6e);
    const rx = LODGE.rx;
    const top = -LODGE.height;
    const groundRy = 18;
    const baseY = -6;
    const dome = new Path2D();
    dome.ellipse(0, baseY, rx, baseY - top, 0, Math.PI, Math.PI * 2);
    dome.ellipse(0, baseY, rx, groundRy, 0, 0, Math.PI);
    // Contact shade at the base.
    softShadow(ctx, 4, baseY + 6, rx + 10, groundRy + 6, 0.45);
    ctx.lineWidth = 3;
    ctx.strokeStyle = P.ink;
    ctx.stroke(dome);
    ctx.save();
    ctx.clip(dome);
    shadedEllipse(ctx, 0, baseY - 14, rx * 1.05, (baseY - top) * 1.05, 0, MUD, 0.6);
    // Sticks laid over the dome, far ones first, each lit along its top edge.
    const sticks: { x: number; y: number; a: number; len: number }[] = [];
    for (let i = 0; i < 120; i += 1) {
      const u = rand() * 2 - 1;
      const v = rand();
      const x = u * rx * 0.98;
      const span = Math.sqrt(Math.max(0, 1 - u * u));
      const y = baseY + groundRy * 0.6 - v * ((baseY - top) * span + groundRy * 0.6);
      // Sticks follow the dome: flatter near the top, slanting toward the sides.
      const a = u * 0.9 + (rand() - 0.5) * 1.1;
      sticks.push({ x, y, a, len: 14 + rand() * 18 });
    }
    sticks.sort((a, b) => a.y - b.y);
    ctx.lineCap = 'round';
    for (const s of sticks) {
      const dx = Math.cos(s.a) * s.len * 0.5;
      const dy = Math.sin(s.a) * s.len * 0.5;
      const nx = s.x / rx;
      const ny = (s.y - (baseY - 20)) / (baseY - top);
      const lit = -0.56 * nx - 0.83 * ny;
      const tone = lit > 0.35 ? '#c79257' : lit > -0.1 ? '#946238' : lit > -0.5 ? '#6e4527' : '#4a2c17';
      ctx.strokeStyle = 'rgba(30, 18, 8, 0.75)';
      ctx.lineWidth = 4.2;
      ctx.beginPath();
      ctx.moveTo(s.x - dx, s.y - dy);
      ctx.lineTo(s.x + dx, s.y + dy);
      ctx.stroke();
      ctx.strokeStyle = tone;
      ctx.lineWidth = 2.6;
      ctx.stroke();
      ctx.strokeStyle = lit > -0.2 ? 'rgba(255, 220, 160, 0.45)' : 'rgba(255, 220, 160, 0.15)';
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(s.x - dx - 0.4, s.y - dy - 0.9);
      ctx.lineTo(s.x + dx - 0.4, s.y + dy - 0.9);
      ctx.stroke();
    }
    // Mud packed between sticks, and the dome's own shade on its lower right.
    for (let i = 0; i < 26; i += 1) {
      const x = (rand() * 2 - 1) * rx * 0.85;
      const y = baseY - rand() * (baseY - top) * 0.85;
      ellipse(ctx, x, y, 3 + rand() * 4, 2 + rand() * 2, 'rgba(70, 48, 30, 0.6)', rand());
    }
    ctx.fillStyle = linear(ctx, -rx * 0.4, top, rx, baseY + groundRy, [
      [0, 'rgba(255, 214, 140, 0.18)'],
      [0.45, 'rgba(0, 0, 0, 0)'],
      [1, 'rgba(20, 12, 6, 0.45)'],
    ]);
    ctx.fillRect(-rx, top, rx * 2, baseY - top + groundRy);
    ctx.restore();

    // Woodpile beside the door: where the logs go.
    const pile: [number, number][] = [
      [-44, -4],
      [-32, -4],
      [-38, -12],
    ];
    for (const [x, y] of pile) {
      roundLog(ctx, x, y);
    }

    // The door: a dark arch with warm light inside and a stick frame.
    const door = new Path2D();
    door.moveTo(-13, 0);
    door.lineTo(-13, -16);
    door.arc(0, -16, 13, Math.PI, 0);
    door.lineTo(13, 0);
    door.closePath();
    ctx.fillStyle = '#1c110a';
    ctx.fill(door);
    ctx.save();
    ctx.clip(door);
    const glow = ctx.createRadialGradient(0, -6, 1, 0, -10, 22);
    glow.addColorStop(0, 'rgba(255, 196, 102, 0.95)');
    glow.addColorStop(0.5, 'rgba(232, 132, 50, 0.5)');
    glow.addColorStop(1, 'rgba(60, 30, 10, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(-14, -30, 28, 30);
    ctx.restore();
    ctx.lineWidth = 3.4;
    ctx.strokeStyle = P.ink;
    ctx.stroke(door);
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#c08a52';
    ctx.stroke(door);
    // Light spilling over the sill.
    ellipse(ctx, 0, 1.5, 14, 3, 'rgba(255, 196, 102, 0.35)');

    // Chimney of stacked stones on the upper right, smoke comes out of its mouth.
    const cx = LODGE.chimney.x;
    const ctop = LODGE.chimney.y;
    const stones: [number, number, number][] = [
      [cx - 4, ctop + 22, 6],
      [cx + 4, ctop + 21, 6],
      [cx - 3, ctop + 14, 5.5],
      [cx + 4, ctop + 13, 5.5],
      [cx - 3, ctop + 6, 5.5],
      [cx + 3.5, ctop + 5.5, 5.5],
    ];
    for (const [x, y, r] of stones) {
      ellipse(ctx, x, y, r + 1.4, r * 0.8 + 1.4, P.ink);
    }
    for (const [x, y, r] of stones) shadedEllipse(ctx, x, y, r, r * 0.8, 0, { light: '#d8d6c8', base: '#9a9a8e', dark: '#5c5d55' }, 0.5);
    ellipse(ctx, cx, ctop + 1.5, 7.4, 3.4, P.ink);
    ellipse(ctx, cx, ctop + 1.5, 5.6, 2.2, '#20140c');

    // Grass and pebbles where the dome meets the ground.
    for (let i = 0; i < 14; i += 1) {
      const a = Math.PI * (0.05 + rand() * 0.9);
      const x = Math.cos(a) * (rx + 2);
      const y = baseY + Math.sin(a) * groundRy;
      if (Math.abs(x) < 18) continue;
      ctx.strokeStyle = rand() < 0.5 ? '#5f9146' : '#8fbd5e';
      ctx.lineWidth = 1.6;
      for (let k = -1; k <= 1; k += 1) {
        ctx.beginPath();
        ctx.moveTo(x + k * 1.6, y + 1);
        ctx.lineTo(x + k * 2.8, y - 5 - rand() * 3);
        ctx.stroke();
      }
    }
  });

/** A short log seen end-on (for the woodpile): bark ring and lit end grain. */
const roundLog = (ctx: CanvasRenderingContext2D, x: number, y: number): void => {
  ellipse(ctx, x, y, 7.4, 6.6, P.ink);
  ellipse(ctx, x, y, 6.2, 5.4, '#6b4024');
  ellipse(ctx, x - 0.5, y - 0.4, 4.8, 4.2, P.endGrain);
  ctx.strokeStyle = P.endGrainDark;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.ellipse(x - 0.5, y - 0.4, 2.8, 2.4, 0, 0, Math.PI * 2);
  ctx.stroke();
  ellipse(ctx, x - 0.5, y - 0.4, 0.9, 0.8, '#8a5a32');
};
