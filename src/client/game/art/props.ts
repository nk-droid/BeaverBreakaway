import { canvas, ellipse, linear, P, rng, shadedEllipse, softShadow, type Tones } from './core.ts';

/**
 * Tall props in 3/4 view, each standing on a ground point so the scene can
 * y-sort it against the beaver: broadleaf trees (a rooted trunk under a
 * three-tier canopy), birches, pines and spruces (stacked skirts), rocks
 * (lit top faces over darker sides), low bushes, and the lodge (a dome of
 * sticks and mud with a glowing door). Every silhouette gets a warm rim of
 * light on its upper-left edge. Cast shadows are baked into the ground;
 * only the contact shade travels with the sprite.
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

const LEAF_EDGE = '#15281a';
const BARK: Tones = { light: '#b07a4a', base: '#6b4428', dark: '#33200f' };

type Lobe = { x: number; y: number; r: number };

/** A path of circles (their union, for clipping and silhouettes). */
const lobePath = (lobes: readonly Lobe[], dx = 0, dy = 0, grow = 0): Path2D => {
  const p = new Path2D();
  for (const l of lobes) {
    p.moveTo(l.x + dx + l.r + grow, l.y + dy);
    p.arc(l.x + dx, l.y + dy, l.r + grow, 0, Math.PI * 2);
  }
  return p;
};

/**
 * A warm rim of light along the upper-left edge of a silhouette: the shape
 * minus itself nudged down and right, laid over the sprite. Painted on a
 * scratch canvas with the same transform so it lines up exactly.
 */
const rimLight = (ctx: CanvasRenderingContext2D, shape: Path2D, color: string, alpha: number, dx = 1.8, dy = 2.6): void => {
  const [c, tctx] = canvas(ctx.canvas.width, ctx.canvas.height);
  tctx.setTransform(ctx.getTransform());
  tctx.fillStyle = color;
  tctx.fill(shape);
  tctx.globalCompositeOperation = 'destination-out';
  tctx.translate(dx, dy);
  tctx.fill(shape);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = alpha;
  ctx.drawImage(c, 0, 0);
  ctx.restore();
};

/** A trunk with a root flare and bark furrows, lit from the left; `lean` tilts its top. */
const trunk = (ctx: CanvasRenderingContext2D, top: number, halfTop: number, halfBase: number, tones: Tones = BARK, lean = 0): void => {
  // Contact shade where the roots meet the ground.
  ellipse(ctx, 1.5, 0.6, halfBase * 2.4, halfBase * 0.7, 'rgba(18, 26, 16, 0.4)');
  const p = new Path2D();
  p.moveTo(-halfBase - 4, 0.5);
  p.quadraticCurveTo(-halfBase - 0.5, -1.5, -halfTop + lean * 0.4, top * 0.45);
  p.lineTo(-halfTop + lean, top);
  p.lineTo(halfTop + lean, top);
  p.lineTo(halfTop + lean * 0.4, top * 0.45);
  p.quadraticCurveTo(halfBase + 0.5, -1.5, halfBase + 4.5, 0.5);
  // Root bumps along the base.
  p.quadraticCurveTo(halfBase * 0.5, 2.4, 1, 1);
  p.quadraticCurveTo(-halfBase * 0.5, 2.6, -halfBase - 4, 0.5);
  p.closePath();
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = LEAF_EDGE;
  ctx.stroke(p);
  ctx.fillStyle = linear(ctx, -halfBase, 0, halfBase, 0, [
    [0, tones.light],
    [0.45, tones.base],
    [1, tones.dark],
  ]);
  ctx.fill(p);
  ctx.save();
  ctx.clip(p);
  ctx.strokeStyle = 'rgba(30, 16, 6, 0.45)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  for (const x of [-halfTop * 0.35, halfTop * 0.4, halfTop * 0.05]) {
    ctx.moveTo(x, top * 0.1);
    ctx.lineTo(x + lean * 0.6, top * 0.9);
  }
  ctx.stroke();
  // Ground shade climbing the base of the trunk.
  ctx.fillStyle = linear(ctx, 0, 0, 0, top * 0.35, [
    [0, 'rgba(18, 26, 16, 0.45)'],
    [1, 'rgba(18, 26, 16, 0)'],
  ]);
  ctx.fillRect(-halfBase - 5, top * 0.35, halfBase * 2 + 10, -top * 0.35 + 3);
  ctx.restore();
};

/** Leaf dabs inside a canopy: bright toward the light, dark down and right. */
const leafDabs = (ctx: CanvasRenderingContext2D, rand: () => number, cx: number, cy: number, R: number, count: number, light: string, dark: string): void => {
  const lit = new Path2D();
  const shade = new Path2D();
  for (let i = 0; i < count; i += 1) {
    const a = rand() * Math.PI * 2;
    const d = rand() * R;
    const x = cx + Math.cos(a) * d;
    const y = cy + Math.sin(a) * d * 0.9;
    const facing = -0.56 * (x - cx) - 0.83 * (y - cy) + (rand() - 0.5) * R * 0.25;
    const target = facing > R * 0.15 ? lit : facing < -R * 0.25 ? shade : null;
    if (!target) continue;
    target.moveTo(x + 2.6, y);
    target.ellipse(x, y, 2.6, 1.8, -0.5, 0, Math.PI * 2);
  }
  ctx.fillStyle = light;
  ctx.fill(lit);
  ctx.fillStyle = dark;
  ctx.fill(shade);
};

/** Lobes on a ring (and one in the middle) for a canopy tier. */
const tierLobes = (rand: () => number, cx: number, cy: number, R: number, count: number, squash = 0.86): Lobe[] => {
  const out: Lobe[] = [];
  const turn = rand() * Math.PI * 2;
  for (let i = 0; i < count; i += 1) {
    const a = (i / count) * Math.PI * 2 + turn + (rand() - 0.5) * 0.4;
    const d = R * (0.5 + rand() * 0.14);
    out.push({ x: cx + Math.cos(a) * d * 1.05, y: cy + Math.sin(a) * d * squash, r: R * (0.42 + rand() * 0.12) });
  }
  out.push({ x: cx - R * 0.05, y: cy - R * 0.08, r: R * 0.6 });
  return out;
};

/**
 * Paints a layered canopy: tiers from the broad, shaded skirt up to a small
 * sunlit crown, each casting a soft shade on the tier below, then a warm
 * rim of light on the upper-left edge and shade gathering underneath.
 */
const canopy = (ctx: CanvasRenderingContext2D, rand: () => number, tiers: { cy: number; R: number; n: number; tones: Tones }[], dabs: { light: string; dark: string }, x0 = 0): Path2D => {
  const all = tiers.map((t) => tierLobes(rand, x0 + (rand() - 0.5) * 3, t.cy, t.R, t.n));
  const silhouette = lobePath(all.flat());
  ctx.strokeStyle = LEAF_EDGE;
  ctx.lineWidth = 2.6;
  ctx.stroke(silhouette);
  ctx.save();
  ctx.clip(silhouette);
  tiers.forEach((tier, i) => {
    const lobes = [...all[i]!].sort((a, b) => a.y - b.y);
    if (i > 0) {
      ctx.fillStyle = 'rgba(8, 26, 14, 0.38)';
      ctx.fill(lobePath(lobes, 2.2, 4));
    }
    for (const l of lobes) shadedEllipse(ctx, l.x, l.y, l.r, l.r * 0.94, 0, tier.tones, 0.5);
    leafDabs(ctx, rand, x0, tier.cy, tier.R, 22 + i * 6, dabs.light, dabs.dark);
  });
  const bottom = tiers[0]!;
  ctx.fillStyle = linear(ctx, 0, bottom.cy, 0, bottom.cy + bottom.R, [
    [0, 'rgba(12, 30, 18, 0)'],
    [1, 'rgba(12, 30, 18, 0.5)'],
  ]);
  ctx.fillRect(x0 - bottom.R - 8, bottom.cy, bottom.R * 2 + 16, bottom.R + 6);
  ctx.restore();
  rimLight(ctx, silhouette, '#ffe7a6', 0.55);
  return silhouette;
};

const LEAF_LOW: Tones = { light: '#7fb45a', base: '#336a3c', dark: '#173322' };
const LEAF_MID: Tones = { light: '#a3d06a', base: '#45804a', dark: '#1f3f2a' };
const LEAF_TOP: Tones = { light: '#c8e384', base: '#5c9a52', dark: '#2a5034' };

/** A broadleaf tree: a rooted trunk under a three-tier canopy. */
export const paintTree = (variant: number): PropSprite =>
  prop(100, 110, 50, 100, 1.5, (ctx) => {
    const rand = rng(0x51a7 + variant * 977);
    const lean = (variant - 1) * 1.5;
    trunk(ctx, -32, 4, 5.5, BARK, lean);
    const R = 33 + variant * 1.5;
    canopy(
      ctx,
      rand,
      [
        { cy: -40, R, n: 7 + (variant % 2), tones: LEAF_LOW },
        { cy: -52, R: R * 0.74, n: 6, tones: LEAF_MID },
        { cy: -63, R: R * 0.42, n: 4, tones: LEAF_TOP },
      ],
      { light: 'rgba(206, 232, 130, 0.55)', dark: 'rgba(12, 34, 20, 0.4)' },
      lean
    );
  });

const BIRCH_BARK: Tones = { light: '#fbf8ee', base: '#e2dccb', dark: '#9d9585' };
const BIRCH_LOW: Tones = { light: '#b5d872', base: '#5f9a46', dark: '#2a5028' };
const BIRCH_TOP: Tones = { light: '#e2ef98', base: '#8cbf58', dark: '#3d6e30' };

/** A birch: a slender white trunk with dark marks under a light, airy canopy. */
export const paintBirch = (variant: number): PropSprite =>
  prop(84, 116, 42, 106, 1.5, (ctx) => {
    const rand = rng(0xb1c4 + variant * 211);
    const lean = variant === 0 ? -3 : 3;
    trunk(ctx, -56, 2.6, 3.8, BIRCH_BARK, lean);
    // Black birch marks across the trunk, and a bare branch.
    ctx.fillStyle = '#2b2620';
    for (let i = 0; i < 6; i += 1) {
      const t = 0.12 + i * 0.13 + rand() * 0.05;
      const y = -56 * t;
      const x = lean * t - 2.8 + rand() * 2;
      ctx.fillRect(x, y, 2 + rand() * 2.2, 0.9 + rand() * 0.6);
    }
    ctx.strokeStyle = '#3a3128';
    ctx.lineWidth = 1.3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(lean * 0.6, -34);
    ctx.lineTo(lean * 0.6 + (variant === 0 ? 9 : -9), -44);
    ctx.stroke();
    canopy(
      ctx,
      rand,
      [
        { cy: -58, R: 24, n: 6, tones: BIRCH_LOW },
        { cy: -70, R: 17, n: 5, tones: BIRCH_TOP },
      ],
      { light: 'rgba(240, 246, 170, 0.6)', dark: 'rgba(30, 60, 26, 0.35)' },
      lean
    );
  });

const PINE: Tones = { light: '#6fa864', base: '#2d5e40', dark: '#163222' };
const SPRUCE: Tones = { light: '#5f9a6a', base: '#244f42', dark: '#102a22' };

/** A pine or spruce: scalloped skirts stacked bottom to top, each lit on its left side. */
export const paintPine = (variant: number): PropSprite =>
  prop(76, 132, 38, 122, 1.5, (ctx) => {
    const rand = rng(0x9e37 + variant * 613);
    const spruce = variant === 2;
    const tones = spruce ? SPRUCE : PINE;
    trunk(ctx, -16, 3.2, 4.5);
    const tiers = spruce ? 5 : 4;
    const shapes: Path2D[] = [];
    for (let i = 0; i < tiers; i += 1) {
      const base = -10 - i * (spruce ? 19 : 21 + variant * 1.5);
      const half = (spruce ? 25 : 30) - i * (spruce ? 4.6 : 6.6) + rand() * 2;
      const height = (spruce ? 30 : 34) - i * 2.5;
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
      shapes.push(shape);
      if (i > 0) {
        // The skirt above shades the one below it.
        ctx.fillStyle = 'rgba(8, 24, 14, 0.4)';
        ctx.fill(path(1.5, 3.5));
      }
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = LEAF_EDGE;
      ctx.stroke(shape);
      ctx.fillStyle = linear(ctx, -half, apex, half, base, [
        [0, tones.light],
        [0.45, tones.base],
        [1, tones.dark],
      ]);
      ctx.fill(shape);
      ctx.save();
      ctx.clip(shape);
      const needles = new Path2D();
      for (let k = 0; k < 5; k += 1) {
        const t = 0.25 + k * 0.15;
        needles.moveTo(-half * t * 0.9, apex + height * t);
        needles.lineTo(-half * t * 0.35, apex + height * t + 4);
      }
      ctx.strokeStyle = 'rgba(170, 214, 120, 0.5)';
      ctx.lineWidth = 1.4;
      ctx.stroke(needles);
      const shade = new Path2D();
      for (let k = 0; k < 4; k += 1) {
        const t = 0.35 + k * 0.17;
        shade.moveTo(half * t * 0.85, apex + height * t);
        shade.lineTo(half * t * 0.3, apex + height * t + 4);
      }
      ctx.strokeStyle = 'rgba(6, 20, 12, 0.35)';
      ctx.stroke(shade);
      ctx.restore();
    }
    const all = new Path2D();
    for (const s of shapes) all.addPath(s);
    rimLight(ctx, all, '#ffe2a0', 0.45, 1.6, 2);
  });

const ROCK_TOP: Tones = { light: '#e4e1d2', base: '#a9a89b', dark: '#7a7b71' };
const ROCK_WARM: Tones = { light: '#ece0c8', base: '#b3a28a', dark: '#857561' };

/** One stone: a darker side face under a lit top face; returns nothing, paints at (x, 0). */
const stone = (ctx: CanvasRenderingContext2D, rand: () => number, x: number, rx: number, ry: number, h: number, warm: boolean, moss: boolean): void => {
  // The front of the side face meets the ground at the ground point.
  const cy = -h - ry * 0.85;
  const pts: { x: number; y: number }[] = [];
  const count = 11;
  for (let i = 0; i < count; i += 1) {
    const a = (i / count) * Math.PI * 2;
    const k = 0.84 + rand() * 0.22;
    pts.push({ x: x + Math.cos(a) * rx * k, y: cy + Math.sin(a) * ry * k });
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
  // The body: the top outline, with its front half dropped by the stone's height.
  const body = pts.map((pt) => ({ x: x + (pt.x - x) * 1.03, y: pt.y > cy ? pt.y + h : pt.y + Math.max(0, (pt.y - cy + ry) / (2 * ry)) * 2 }));
  const bodyPath = smooth(body);
  const topPath = smooth(pts);
  ellipse(ctx, x + 2, -1, rx * 1.05, Math.max(3, ry * 0.45), 'rgba(20, 26, 20, 0.4)');
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = '#2f302b';
  ctx.stroke(bodyPath);
  ctx.fillStyle = linear(ctx, x - rx, 0, x + rx, 0, [
    [0, warm ? '#9a8c78' : '#8d8d82'],
    [0.5, warm ? '#6f6252' : P.rockDark],
    [1, warm ? '#4c4236' : P.rockDeep],
  ]);
  ctx.fill(bodyPath);
  ctx.save();
  ctx.clip(bodyPath);
  ctx.fillStyle = linear(ctx, 0, cy + ry, 0, cy + ry + h, [
    [0, 'rgba(0, 0, 0, 0)'],
    [1, 'rgba(20, 22, 18, 0.35)'],
  ]);
  ctx.fillRect(x - rx - 4, cy, rx * 2 + 8, ry + h + 6);
  ctx.restore();
  ctx.save();
  ctx.clip(topPath);
  shadedEllipse(ctx, x, cy, rx * 1.05, ry * 1.1, 0, warm ? ROCK_WARM : ROCK_TOP, 0.55);
  if (moss) {
    ellipse(ctx, x - rx * 0.35, cy - ry * 0.25, rx * 0.34, ry * 0.34, 'rgba(120, 150, 70, 0.75)', -0.3);
    ellipse(ctx, x - rx * 0.42, cy - ry * 0.35, rx * 0.17, ry * 0.17, 'rgba(170, 196, 98, 0.8)', -0.3);
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(255, 250, 230, 0.55)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.ellipse(x, cy, rx * 0.92, ry * 0.92, 0, Math.PI * 0.95, Math.PI * 1.6);
  ctx.stroke();
  if (h > 8) {
    ctx.strokeStyle = 'rgba(30, 30, 26, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + rx * 0.25, cy + ry * 0.7);
    ctx.lineTo(x + rx * 0.35, cy + ry + h * 0.4);
    ctx.lineTo(x + rx * 0.22, cy + ry + h * 0.75);
    ctx.stroke();
  }
};

/** Rocks: a mossy boulder, a bare one, a tall one, a flat warm slab and a cluster of three. */
export const paintRock = (variant: number): PropSprite =>
  prop(62, 52, 31, 44, 1.5, (ctx) => {
    const rand = rng(0x70c4 + variant * 331);
    if (variant === 3) {
      stone(ctx, rand, 0, 24, 12, 6, true, false);
    } else if (variant === 4) {
      stone(ctx, rand, -5, 16, 9, 10, false, true);
      ctx.save();
      ctx.translate(0, 3);
      stone(ctx, rand, 13, 8, 5, 5, true, false);
      stone(ctx, rand, -17, 7, 4, 4, false, false);
      ctx.restore();
    } else {
      stone(ctx, rand, 0, 20 + variant * 1.2, 11, 9 + variant * 2.5, variant === 2, variant !== 1);
    }
  });

const BUSH: Tones = { light: '#8fc25e', base: '#3c7a3e', dark: '#1a3a22' };
const BUSH_DARK: Tones = { light: '#6a9e52', base: '#2c5c34', dark: '#12281a' };

/** A low shrub (decoration only): a round one, one in flower, and dark undergrowth. */
export const paintBush = (variant: number): PropSprite =>
  prop(46, 34, 23, 28, 1.5, (ctx) => {
    const rand = rng(0xb05 + variant * 97);
    ellipse(ctx, 2, -0.5, 17, 4.2, 'rgba(18, 28, 18, 0.4)');
    const lobes: Lobe[] = [];
    const n = 5 + (variant % 2);
    for (let i = 0; i < n; i += 1) {
      const t = i / (n - 1);
      lobes.push({ x: -13 + t * 26 + (rand() - 0.5) * 3, y: -8 - Math.sin(t * Math.PI) * 6 + (rand() - 0.5) * 2, r: 6 + Math.sin(t * Math.PI) * 3 + rand() * 1.5 });
    }
    lobes.push({ x: (rand() - 0.5) * 4, y: -15, r: 7 });
    const silhouette = lobePath(lobes);
    ctx.strokeStyle = LEAF_EDGE;
    ctx.lineWidth = 2.2;
    ctx.stroke(silhouette);
    for (const l of [...lobes].sort((a, b) => a.y - b.y)) shadedEllipse(ctx, l.x, l.y, l.r, l.r * 0.9, 0, variant === 2 ? BUSH_DARK : BUSH, 0.5);
    ctx.save();
    ctx.clip(silhouette);
    leafDabs(ctx, rand, 0, -11, 14, 16, 'rgba(200, 230, 130, 0.5)', 'rgba(10, 30, 16, 0.35)');
    if (variant === 1) {
      for (let i = 0; i < 9; i += 1) {
        const x = (rand() - 0.5) * 24;
        const y = -6 - rand() * 14;
        ellipse(ctx, x, y, 1.7, 1.5, rand() < 0.5 ? '#fff3e0' : '#f4a6b6');
        ellipse(ctx, x, y, 0.6, 0.6, '#e2a13a');
      }
    }
    ctx.fillStyle = linear(ctx, 0, -10, 0, 0, [
      [0, 'rgba(10, 26, 16, 0)'],
      [1, 'rgba(10, 26, 16, 0.4)'],
    ]);
    ctx.fillRect(-22, -10, 44, 12);
    ctx.restore();
    rimLight(ctx, silhouette, '#ffe7a6', 0.45, 1.4, 2);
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
