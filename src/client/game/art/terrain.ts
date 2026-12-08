import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { Tile } from '../../../shared/contracts/rules.ts';
import { Batch, canvas, linear, P, rng, TILE_PX } from './core.ts';
import { SHADOW_SLOPE } from './geometry.ts';
import type { Decoration, PropPlacement } from './layout.ts';
import type { PropSprite } from './props.ts';

/**
 * The static ground: grass with sunlit tufts, worn paths with ruts and
 * pebbles, water that deepens away from its banks (an earth face and shade
 * under the north bank, foam and sand on the sunny side), the darker forest
 * floor at the map border, bushes and flower clumps, and every tall prop's
 * soft multi-lobe shadow falling to the lower right. The same painter draws
 * the game's ground once per challenge at full size and the map snapshots
 * at any size (`scale`), with fine detail thinned out (`detail`) when small.
 * Trees, rocks, the lodge, bridges, logs and everything that moves are
 * separate sprites.
 */

const smoothstep = (a: number, b: number, t: number): number => {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

const mix = (a: readonly number[], b: readonly number[], t: number): number[] => a.map((v, i) => v + (b[i]! - v) * t);

const WATER_RAMP: readonly (readonly [number, readonly number[]])[] = [
  [0, [146, 196, 178]],
  [0.14, [86, 168, 186]],
  [0.5, [50, 130, 166]],
  [1, [30, 86, 122]],
];

const waterColor = (t: number): number[] => {
  for (let i = 1; i < WATER_RAMP.length; i += 1) {
    const [t1, c1] = WATER_RAMP[i]!;
    const [t0, c0] = WATER_RAMP[i - 1]!;
    if (t <= t1) return mix(c0, c1, smoothstep(t0, t1, t));
  }
  return [...WATER_RAMP[WATER_RAMP.length - 1]![1]];
};

export type LodgeShadow = { x: number; y: number; scale: number; rx: number; height: number };

export type GroundOptions = {
  props: readonly PropPlacement[];
  decorations: readonly Decoration[];
  lodge: LodgeShadow;
  /** Bush sprites by variant, for decorations. */
  bushes: readonly PropSprite[];
  /** Device pixels per world pixel (1 for the game). */
  scale: number;
  /** 0..1: how much fine texture (blades, speckle, pebbles) to paint. */
  detail: number;
};

/** Paints the ground for `manifest` into `ctx`, scaled from world pixels by `options.scale`. */
export const paintGround = (ctx: CanvasRenderingContext2D, manifest: DailyManifest, options: GroundOptions): void => {
  const { props, decorations, lodge, bushes, scale, detail } = options;
  const n = manifest.world.widthTiles;
  const T = TILE_PX;
  const size = n * T;
  const k = (count: number): number => Math.round(count * detail);
  ctx.save();
  ctx.scale(scale, scale);
  const tiles = manifest.world.tiles;
  const rand = rng(manifest.seed ^ 0x9e3779b9);
  // Off the map, the nearest edge tile continues (rivers flow on, the forest goes on).
  const at = (x: number, y: number): number => tiles[Math.min(n - 1, Math.max(0, y)) * n + Math.min(n - 1, Math.max(0, x))]!;
  const isWater = (x: number, y: number): boolean => at(x, y) === Tile.WATER;
  const inMap = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < n && y < n;

  // ---------------------------------------------------------------- grass
  ctx.fillStyle = P.grass;
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 80; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const r = T * (1.2 + rand() * 2.8);
    const light = rand() < 0.5;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, light ? 'rgba(220, 240, 150, 0.17)' : 'rgba(40, 80, 30, 0.15)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // Golden-hour wash: warm from the upper left, cooler toward the lower right.
  ctx.fillStyle = linear(ctx, 0, 0, size, size, [
    [0, 'rgba(255, 214, 130, 0.16)'],
    [0.55, 'rgba(255, 214, 130, 0)'],
    [1, 'rgba(30, 50, 80, 0.1)'],
  ]);
  ctx.fillRect(0, 0, size, size);
  // Fine speckle so flat grass never looks plastic; blades leaning toward
  // the light catch it, the rest sit in their own shade.
  const grass = new Batch();
  for (let i = 0; i < k(n * n * 7); i += 1) {
    grass.fill(rand() < 0.5 ? 'rgba(40, 80, 30, 0.16)' : 'rgba(210, 236, 150, 0.16)').rect(rand() * size, rand() * size, 1.6, 1.6);
  }
  for (let i = 0; i < k(n * n * 3); i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const lean = (rand() - 0.5) * 5;
    grass.line(lean < 0 ? 'rgba(156, 200, 108, 0.5)' : 'rgba(95, 145, 70, 0.5)', 1.5, x, y, x + lean, y - 4 - rand() * 4);
  }
  // Tufts: a small cast shadow, dark blades behind, sunlit blades in front.
  for (let i = 0; i < k(110); i += 1) {
    const tx = Math.floor(rand() * n);
    const ty = Math.floor(rand() * n);
    if (at(tx, ty) !== Tile.GRASS) continue;
    const x = tx * T + 8 + rand() * (T - 16);
    const y = ty * T + 12 + rand() * (T - 18);
    grass.ellipse('rgba(24, 40, 28, 0.22)', x + 3, y + 1, 7, 2.4, 0.2);
    for (let k = -2; k <= 2; k += 1) {
      const p = grass.stroke(k > 0 ? 'rgba(58, 100, 48, 0.85)' : k < 0 ? 'rgba(150, 196, 96, 0.9)' : 'rgba(104, 150, 70, 0.9)', 2);
      p.moveTo(x + k * 1.6, y);
      p.quadraticCurveTo(x + k * 2.6, y - 5, x + k * 3.6, y - 8 - rand() * 3);
    }
  }
  // Flowers with a dot of shade.
  for (let i = 0; i < k(52); i += 1) {
    const tx = Math.floor(rand() * n);
    const ty = Math.floor(rand() * n);
    if (at(tx, ty) !== Tile.GRASS) continue;
    const x = tx * T + 10 + rand() * (T - 20);
    const y = ty * T + 10 + rand() * (T - 20);
    const pick = rand();
    const petal = pick < 0.4 ? '#fff6e3' : pick < 0.75 ? '#f6d36b' : '#f2a58a';
    grass.ellipse('rgba(24, 40, 28, 0.25)', x + 1.5, y + 2, 4.4, 2.4);
    for (let k = 0; k < 4; k += 1) grass.ellipse(petal, x + Math.cos(k * 1.57) * 2.4, y + Math.sin(k * 1.57) * 2.4, 2, 2);
    grass.ellipse('#d6862a', x, y, 1.6, 1.6);
  }
  grass.draw(ctx);

  // ---------------------------------------------------------------- forest floor at the border
  const edge = T * 1.7;
  for (const [x0, y0, x1, y1, rx, ry, rw, rh] of [
    [0, 0, edge, 0, 0, 0, edge, size],
    [size, 0, size - edge, 0, size - edge, 0, edge, size],
    [0, 0, 0, edge, 0, 0, size, edge],
    [0, size, 0, size - edge, 0, size - edge, size, edge],
  ] as const) {
    ctx.fillStyle = linear(ctx, x0, y0, x1, y1, [
      [0, 'rgba(18, 40, 24, 0.55)'],
      [0.55, 'rgba(18, 40, 24, 0.18)'],
      [1, 'rgba(18, 40, 24, 0)'],
    ]);
    ctx.fillRect(rx, ry, rw, rh);
  }

  // ---------------------------------------------------------------- paths
  const isPath = (x: number, y: number): boolean => inMap(x, y) && tiles[y * n + x] === Tile.PATH;
  const segments: [number, number, number, number][] = [];
  const dots: [number, number][] = [];
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isPath(x, y)) continue;
      const cx = x * T + T / 2;
      const cy = y * T + T / 2;
      dots.push([cx, cy]);
      if (isPath(x + 1, y)) segments.push([cx, cy, cx + T, cy]);
      if (isPath(x, y + 1)) segments.push([cx, cy, cx, cy + T]);
    }
  }
  const strokeNetwork = (width: number, style: string | CanvasGradient, dx = 0, dy = 0): void => {
    ctx.strokeStyle = style;
    ctx.fillStyle = style;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const [ax, ay, bx, by] of segments) {
      ctx.moveTo(ax + dx, ay + dy);
      ctx.lineTo(bx + dx, by + dy);
    }
    ctx.stroke();
    for (const [x, y] of dots) {
      ctx.beginPath();
      ctx.arc(x + dx, y + dy, width / 2, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  if (dots.length > 0) {
    // The grass edge stands a little above the path: a shaded rim on its upper-left side.
    strokeNetwork(T * 0.94, 'rgba(60, 80, 40, 0.35)', -1.5, -2);
    strokeNetwork(T * 0.9, P.pathEdge);
    strokeNetwork(T * 0.8, P.path);
    strokeNetwork(T * 0.4, 'rgba(240, 214, 165, 0.45)');
    // Ruts: a shaded groove with a sunlit far wall; pebbles with shade and a glint.
    const ruts = new Batch();
    for (const [ax, ay, bx, by] of segments) {
      const horizontal = ay === by;
      for (const off of [-11, 11]) {
        const ox = horizontal ? 0 : off;
        const oy = horizontal ? off : 0;
        ruts.line('rgba(140, 98, 52, 0.5)', 3, ax + ox, ay + oy, bx + ox, by + oy);
        const lx = horizontal ? 0 : 1.8;
        const ly = horizontal ? 1.8 : 0;
        ruts.line('rgba(250, 228, 186, 0.55)', 1.2, ax + ox + lx, ay + oy + ly, bx + ox + lx, by + oy + ly);
      }
    }
    for (const [cx, cy] of dots) {
      for (let q = 0; q < k(4); q += 1) {
        const x = cx + (rand() - 0.5) * T * 0.62;
        const y = cy + (rand() - 0.5) * T * 0.62;
        const r = 1.6 + rand() * 1.8;
        ruts.ellipse('rgba(70, 50, 30, 0.35)', x + 1, y + 1.2, r * 1.1, r * 0.8);
        ruts.ellipse(rand() < 0.5 ? '#b49a78' : '#c9b593', x, y, r, r * 0.8);
        ruts.ellipse('rgba(255, 250, 235, 0.7)', x - r * 0.3, y - r * 0.3, r * 0.4, r * 0.3);
      }
    }
    ruts.draw(ctx);
  }

  // ---------------------------------------------------------------- water
  const waterPath = new Path2D();
  let anyWater = false;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      anyWater = true;
      waterPath.rect(x * T, y * T, T, T);
    }
  }
  if (anyWater) {
    // Depth: distance from each water sample to the nearest bank, sampled every
    // few device pixels and smoothed when scaled up.
    const step = Math.max(4, 3 / scale);
    const m = Math.ceil(size / step);
    const [low, lctx] = canvas(m, m);
    const image = lctx.createImageData(m, m);
    const reach = 3;
    for (let j = 0; j < m; j += 1) {
      for (let i = 0; i < m; i += 1) {
        const px = (i + 0.5) * step;
        const py = (j + 0.5) * step;
        const tx = Math.floor(px / T);
        const ty = Math.floor(py / T);
        if (!isWater(tx, ty)) continue;
        let best = reach * T;
        for (let dy = -reach; dy <= reach; dy += 1) {
          for (let dx = -reach; dx <= reach; dx += 1) {
            const nx = tx + dx;
            const ny = ty + dy;
            if (isWater(nx, ny)) continue;
            const ex = Math.max(nx * T - px, 0, px - (nx + 1) * T);
            const ey = Math.max(ny * T - py, 0, py - (ny + 1) * T);
            best = Math.min(best, Math.hypot(ex, ey));
          }
        }
        const [r, g, b] = waterColor(best / (T * 1.15));
        const o = (j * m + i) * 4;
        image.data[o] = r!;
        image.data[o + 1] = g!;
        image.data[o + 2] = b!;
        image.data[o + 3] = 255;
      }
    }
    lctx.putImageData(image, 0, 0);
    ctx.save();
    ctx.clip(waterPath);
    ctx.fillStyle = '#3c93b9';
    ctx.fill(waterPath);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(low, 0, 0, size, size);
    // Soft weed and stone shapes on the bottom.
    const weeds = new Batch();
    for (let i = 0; i < k(n * 2); i += 1) {
      const x = rand() * size;
      const y = rand() * size;
      if (!isWater(Math.floor(x / T), Math.floor(y / T))) continue;
      weeds.ellipse('rgba(16, 60, 70, 0.14)', x, y, 6 + rand() * 10, 3 + rand() * 5, rand() * Math.PI);
    }
    weeds.draw(ctx);
    // Faint reflections of trees standing at the water's edge.
    for (const p of props) {
      if (p.kind === 'rock') continue;
      const tx = p.tile % n;
      const ty = Math.floor(p.tile / n);
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy += 1) for (let dx = -1; dx <= 1; dx += 1) if (isWater(tx + dx, ty + dy)) near = true;
      if (!near) continue;
      const g = ctx.createRadialGradient(p.x + 2, p.y + 16, 2, p.x + 2, p.y + 16, 30 * p.scale);
      g.addColorStop(0, 'rgba(20, 60, 40, 0.3)');
      g.addColorStop(1, 'rgba(20, 60, 40, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(p.x - 40, p.y - 20, 84, 80);
    }
    ctx.restore();

    // Banks, edge by edge.
    const bankBits = new Batch();
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        if (!isWater(x, y)) continue;
        const x0 = x * T;
        const y0 = y * T;
        const north = !isWater(x, y - 1);
        const south = !isWater(x, y + 1);
        const west = !isWater(x - 1, y);
        const east = !isWater(x + 1, y);
        if (west) {
          ctx.fillStyle = linear(ctx, x0, 0, x0 + 12, 0, [
            [0, 'rgba(8, 30, 44, 0.4)'],
            [1, 'rgba(8, 30, 44, 0)'],
          ]);
          ctx.fillRect(x0, y0, 12, T);
          ctx.fillStyle = 'rgba(60, 44, 26, 0.7)';
          ctx.fillRect(x0, y0, 2, T);
        }
        if (east) {
          ctx.fillStyle = 'rgba(226, 246, 248, 0.8)';
          ctx.fillRect(x0 + T - 4, y0, 2, T);
          ctx.fillStyle = 'rgba(40, 70, 80, 0.4)';
          ctx.fillRect(x0 + T - 2, y0, 2, T);
        }
        if (south) {
          ctx.fillStyle = 'rgba(226, 246, 248, 0.85)';
          ctx.fillRect(x0, y0 + T - 5, T, 2.2);
          ctx.fillStyle = 'rgba(40, 70, 80, 0.4)';
          ctx.fillRect(x0, y0 + T - 2, T, 2);
        }
        if (north) {
          // The bank's earth face, seen from the south, then its shade on the water.
          const face = 8;
          ctx.fillStyle = linear(ctx, 0, y0, 0, y0 + face, [
            [0, '#8a6440'],
            [0.6, P.earth],
            [1, P.earthDark],
          ]);
          ctx.fillRect(x0, y0, T, face);
          ctx.fillStyle = linear(ctx, 0, y0 + face, 0, y0 + face + 12, [
            [0, 'rgba(8, 30, 44, 0.42)'],
            [1, 'rgba(8, 30, 44, 0)'],
          ]);
          ctx.fillRect(x0, y0 + face, T, 12);
          ctx.fillStyle = 'rgba(220, 242, 246, 0.55)';
          ctx.fillRect(x0, y0 + face, T, 1.2);
          // Grass hanging over the lip.
          for (let q = 0; q < k(9); q += 1) {
            const bx = x0 + 3 + rand() * (T - 6);
            bankBits.line(rand() < 0.5 ? '#6a9d4e' : '#9cc86c', 1.5, bx, y0 - 1, bx + (rand() - 0.5) * 3, y0 + 2 + rand() * 3);
          }
          ctx.fillStyle = 'rgba(40, 70, 30, 0.6)';
          ctx.fillRect(x0, y0 - 1.5, T, 1.5);
        }
        // Sand and pebbles on the sunny banks (south and east), outside the water.
        const sand = (sx: number, sy: number, w: number, h: number): void => {
          ctx.fillStyle = 'rgba(214, 186, 128, 0.85)';
          ctx.fillRect(sx, sy, w, h);
          for (let q = 0; q < k(3); q += 1) {
            const px = sx + rand() * w;
            const py = sy + rand() * h;
            const r = 1.4 + rand() * 1.6;
            bankBits.ellipse('rgba(70, 60, 45, 0.35)', px + 0.7, py + 0.9, r, r * 0.8);
            bankBits.ellipse(rand() < 0.5 ? '#a7a294' : '#c9c2b0', px, py, r, r * 0.8);
          }
        };
        if (south && inMap(x, y + 1)) sand(x0 - 1, y0 + T, T + 2, 4);
        if (east && inMap(x + 1, y)) sand(x0 + T, y0 - 1, 4, T + 2);
        if (west && inMap(x - 1, y)) {
          ctx.fillStyle = 'rgba(150, 120, 80, 0.5)';
          ctx.fillRect(x0 - 3, y0, 3, T);
        }
      }
    }
    bankBits.draw(ctx);
    // Still glints on open water.
    const glints = new Batch();
    for (let i = 0; i < k(n * 3); i += 1) {
      const x = rand() * size;
      const y = rand() * size;
      if (!isWater(Math.floor(x / T), Math.floor(y / T)) || !isWater(Math.floor((x + 14) / T), Math.floor(y / T))) continue;
      glints.line('rgba(220, 244, 250, 0.32)', 1.6, x, y, x + 7 + rand() * 6, y);
    }
    glints.draw(ctx);
  }

  // ---------------------------------------------------------------- decorations
  const blooms = new Batch();
  const FLOWER = ['#fff6e3', '#f6d36b', '#f2a58a'];
  for (const d of decorations) {
    if (d.kind === 'flowers') {
      const s = d.scale;
      blooms.ellipse('rgba(24, 40, 28, 0.25)', d.x + 2, d.y + 2, 9 * s, 3.4 * s);
      blooms.ellipse('rgba(70, 120, 52, 0.9)', d.x, d.y, 8 * s, 4 * s);
      for (let i = 0; i < 5; i += 1) {
        const a = i * 1.26 + d.variant;
        const fx = d.x + Math.cos(a) * 5 * s;
        const fy = d.y - 2 + Math.sin(a) * 2.6 * s;
        blooms.ellipse(FLOWER[(d.variant + i) % FLOWER.length]!, fx, fy, 2.1 * s, 1.9 * s);
        blooms.ellipse('#d6862a', fx, fy, 0.8 * s, 0.8 * s);
      }
    }
  }
  blooms.draw(ctx);
  for (const d of [...decorations].sort((a, b) => a.y - b.y)) {
    if (d.kind !== 'bush') continue;
    const sprite = bushes[d.variant];
    if (!sprite) continue;
    const w = (d.scale / sprite.res) * sprite.canvas.width;
    const h = (d.scale / sprite.res) * sprite.canvas.height;
    ctx.drawImage(sprite.canvas, d.x - (sprite.ox / sprite.canvas.width) * w, d.y - (sprite.oy / sprite.canvas.height) * h, w, h);
  }

  // ---------------------------------------------------------------- cast shadows
  // Painted opaque on their own layer, then laid down once, so overlaps never
  // double up. Each canopy lobe throws its own soft blob along the light.
  const [shade, sctx] = canvas(ctx.canvas.width, ctx.canvas.height);
  sctx.setTransform(ctx.getTransform());
  const blob = (x: number, y: number, rx: number, ry: number, rotation: number): void => {
    sctx.save();
    sctx.translate(x, y);
    sctx.rotate(rotation);
    sctx.scale(1, ry / rx);
    const g = sctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, 'rgba(22, 38, 64, 1)');
    g.addColorStop(0.55, 'rgba(22, 38, 64, 0.9)');
    g.addColorStop(1, 'rgba(22, 38, 64, 0)');
    sctx.fillStyle = g;
    sctx.beginPath();
    sctx.arc(0, 0, rx, 0, Math.PI * 2);
    sctx.fill();
    sctx.restore();
  };
  const slope = Math.atan2(SHADOW_SLOPE.y, SHADOW_SLOPE.x);
  const along = (p: PropPlacement, height: number): [number, number] => [p.x + height * SHADOW_SLOPE.x, p.y + height * SHADOW_SLOPE.y];
  for (const p of props) {
    const s = p.scale;
    if (p.kind === 'tree') {
      blob(...along(p, 14 * s), 9 * s, 4 * s, slope);
      blob(...along(p, 40 * s), 30 * s, 17 * s, slope);
      blob(...along(p, 46 * s).map((v, i) => v + (i === 0 ? -12 * s : 9 * s)) as [number, number], 18 * s, 11 * s, slope);
      blob(...along(p, 52 * s).map((v, i) => v + (i === 0 ? 14 * s : -6 * s)) as [number, number], 17 * s, 10 * s, slope);
      blob(...along(p, 64 * s), 14 * s, 8 * s, slope);
    } else if (p.kind === 'birch') {
      for (const h of [8, 20, 32]) blob(...along(p, h * s), 4 * s, 2.5 * s, slope);
      blob(...along(p, 56 * s), 22 * s, 13 * s, slope);
      blob(...along(p, 70 * s), 14 * s, 8 * s, slope);
    } else if (p.kind === 'pine') {
      [[18, 30], [38, 24], [58, 17], [78, 10]].forEach(([h, r]) => blob(...along(p, h! * s), r! * s, r! * 0.5 * s, slope));
    } else {
      const wide = p.variant === 3 || p.variant === 4;
      blob(p.x + 7 * s, p.y + 3 * s, (wide ? 27 : 23) * s, (wide ? 10 : 11) * s, slope * 0.6);
    }
  }
  {
    const s = lodge.scale;
    const h = lodge.height * s * 0.5;
    blob(lodge.x + h * SHADOW_SLOPE.x + 6, lodge.y - 6 * s + h * SHADOW_SLOPE.y, (lodge.rx + 16) * s, 30 * s, slope * 0.5);
  }
  ctx.restore();
  // Multiplying a cool blue-grey darkens the ground and cools it, like shade at golden hour.
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 0.42;
  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(shade, 0, 0);
  ctx.restore();

  // Bake subtle golden-hour sunlight bloom and border vignette into the static ground so live play needs zero fullscreen CSS overlays.
  ctx.save();
  ctx.scale(scale, scale);
  const bloom = ctx.createRadialGradient(-size * 0.04, -size * 0.04, 0, size * 0.1, size * 0.08, size * 0.85);
  bloom.addColorStop(0, 'rgba(255, 224, 160, 0.22)');
  bloom.addColorStop(0.55, 'rgba(255, 224, 160, 0.05)');
  bloom.addColorStop(1, 'rgba(255, 224, 160, 0)');
  ctx.fillStyle = bloom;
  ctx.fillRect(0, 0, size, size);

  const vignette = ctx.createRadialGradient(size * 0.5, size * 0.46, size * 0.4, size * 0.5, size * 0.5, size * 0.78);
  vignette.addColorStop(0, 'rgba(32, 22, 10, 0)');
  vignette.addColorStop(1, 'rgba(32, 22, 10, 0.28)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();
};

/** The game's ground: the whole world at one texture pixel per world pixel. */
export const paintTerrain = (manifest: DailyManifest, options: Omit<GroundOptions, 'scale' | 'detail'>, scale = 1): HTMLCanvasElement => {
  const size = manifest.world.widthTiles * TILE_PX;
  const [c, ctx] = canvas(Math.round(size * scale), Math.round(size * scale));
  paintGround(ctx, manifest, { ...options, scale, detail: scale });
  return c;
};

/** Multiply tint for the border forest (deeper shade), matching the live sprites' tint. */
export const BORDER_TINT = 0xc9d6c4;

/**
 * Paints the border forest that nothing can walk behind into the ground,
 * back to front, tinted like the live border sprites.
 */
export const bakeProps = (terrain: HTMLCanvasElement, props: readonly PropPlacement[], sprites: (p: PropPlacement) => PropSprite, scale = 1): void => {
  const ctx = terrain.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(scale, scale);
  drawProps(ctx, props.filter((q) => q.baked), sprites);
  ctx.restore();
};

const tintCache = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();

/**
 * Draws props back to front (world pixels, under the context's transform),
 * the border forest tinted into deeper shade.
 */
export const drawProps = (ctx: CanvasRenderingContext2D, props: readonly PropPlacement[], sprites: (p: PropPlacement) => PropSprite): void => {
  const tint = (sprite: PropSprite): HTMLCanvasElement => {
    let out = tintCache.get(sprite.canvas);
    if (!out) {
      const [c, tctx] = canvas(sprite.canvas.width, sprite.canvas.height);
      tctx.drawImage(sprite.canvas, 0, 0);
      tctx.globalCompositeOperation = 'multiply';
      tctx.fillStyle = `#${BORDER_TINT.toString(16).padStart(6, '0')}`;
      tctx.fillRect(0, 0, c.width, c.height);
      tctx.globalCompositeOperation = 'destination-in';
      tctx.drawImage(sprite.canvas, 0, 0);
      tintCache.set(sprite.canvas, c);
      out = c;
    }
    return out;
  };
  for (const p of [...props].sort((a, b) => a.y - b.y)) {
    const sprite = sprites(p);
    const k = p.scale / sprite.res;
    ctx.drawImage(p.border ? tint(sprite) : sprite.canvas, p.x - sprite.ox * k, p.y - sprite.oy * k, sprite.canvas.width * k, sprite.canvas.height * k);
  }
};

/** Positions (texture px) for drifting ripple highlights on open water. */
export const ripplePoints = (manifest: DailyManifest): { x: number; y: number; phase: number }[] => {
  const n = manifest.world.widthTiles;
  const rand = rng(manifest.seed ^ 0x51ed27);
  const bridgeCells = new Set(manifest.bridges.flatMap((b) => b.cells));
  const out: { x: number; y: number; phase: number }[] = [];
  manifest.world.tiles.forEach((tile, i) => {
    if (tile !== Tile.WATER || bridgeCells.has(i) || rand() > 0.55) return;
    out.push({ x: (i % n) * TILE_PX + 14 + rand() * (TILE_PX - 28), y: Math.floor(i / n) * TILE_PX + 16 + rand() * (TILE_PX - 30), phase: rand() * Math.PI * 2 });
  });
  return out;
};

/** Water tiles (top-left corners, texture px) that carry caustic shimmer. */
export const waterTiles = (manifest: DailyManifest): { x: number; y: number }[] => {
  const n = manifest.world.widthTiles;
  const out: { x: number; y: number }[] = [];
  manifest.world.tiles.forEach((tile, i) => {
    if (tile === Tile.WATER) out.push({ x: (i % n) * TILE_PX, y: Math.floor(i / n) * TILE_PX });
  });
  return out;
};

/** Bakes a single caustic shimmer frame onto all water tiles into one static texture layer. */
export const paintCausticLayer = (manifest: DailyManifest, tile: HTMLCanvasElement, scale = 0.5): HTMLCanvasElement => {
  const n = manifest.world.widthTiles;
  const size = n * TILE_PX;
  const [c, ctx] = canvas(Math.round(size * scale), Math.round(size * scale));
  ctx.scale(scale, scale);
  manifest.world.tiles.forEach((cell, i) => {
    if (cell === Tile.WATER) {
      ctx.drawImage(tile, (i % n) * TILE_PX, Math.floor(i / n) * TILE_PX, TILE_PX, TILE_PX);
    }
  });
  return c;
};
