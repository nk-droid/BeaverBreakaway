import type { BridgeSpec, DailyManifest } from '../../shared/contracts/manifest.ts';
import { Tile } from '../../shared/contracts/rules.ts';

/**
 * Procedural art, painted once per challenge with the 2D canvas and handed
 * to Phaser as textures (nothing to download). Palette: the shell's cozy
 * river valley at golden hour. Shapes favour readable silhouettes: every
 * blocker has a shadow and an outline, water is clearly darker than land,
 * and bridges use dashes (closed), partial planks (building) and rails
 * (open) rather than colour alone.
 */

/** Texture pixels per world tile. The camera scales the 24-tile world to the field. */
export const TILE_PX = 64;
export const WORLD_TILES = 24;
export const WORLD_PX = TILE_PX * WORLD_TILES;
/** World units (1,024 per tile) to texture pixels. */
export const unitsToPx = (units: number): number => (units * TILE_PX) / 1024;

export const PALETTE = {
  grass: '#7fae5a',
  grassDark: '#6a9a4a',
  grassLight: '#93c06a',
  path: '#dcb57d',
  pathEdge: '#b98d58',
  pathLight: '#e8c995',
  bank: '#c9ab74',
  waterShallow: '#4fa0c4',
  waterDeep: '#2d779e',
  foam: '#bfe6ef',
  treeDark: '#24462b',
  tree: '#2f5a37',
  treeMid: '#3d6e3e',
  treeLight: '#5b9150',
  rock: '#8f918a',
  rockDark: '#686a64',
  rockLight: '#bcbdb4',
  wood: '#8a5a32',
  woodDark: '#5e3a1f',
  woodDeep: '#3a2313',
  woodLight: '#c99159',
  cream: '#fff6e3',
  gold: '#f6b94f',
  ink: '#2b1a0e',
  shadow: 'rgba(30, 40, 20, 0.32)',
} as const;
const P = PALETTE;

/** A small deterministic generator (presentation only, seeded by the map). */
export const rng = (seed: number): (() => number) => {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
};

const canvas = (w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] => {
  const c = document.createElement('canvas');
  c.width = Math.ceil(w);
  c.height = Math.ceil(h);
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  return [c, ctx];
};

const ellipse = (ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, fill: string, rotation = 0): void => {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, rotation, 0, Math.PI * 2);
  ctx.fill();
};

const roundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number | number[]): void => {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
};

// ------------------------------------------------------------------ terrain

/** Distance (in tiles, capped) from each water tile to the nearest non-water tile. */
const waterDepth = (tiles: readonly number[], n: number): number[] => {
  const depth: number[] = tiles.map((t) => (t === Tile.WATER ? 99 : 0));
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 0; i < tiles.length; i += 1) {
      if (tiles[i] !== Tile.WATER) continue;
      const x = i % n;
      const y = Math.floor(i / n);
      let best = depth[i]!;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        const neighbour = nx < 0 || ny < 0 || nx >= n || ny >= n ? 0 : depth[ny * n + nx]!;
        best = Math.min(best, neighbour + 1);
      }
      depth[i] = best;
    }
  }
  return depth;
};

const tree = (ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, rand: () => number): void => {
  ellipse(ctx, cx + r * 0.18, cy + r * 0.32, r * 1.02, r * 0.82, P.shadow);
  const wobble = (): number => (rand() - 0.5) * r * 0.18;
  ellipse(ctx, cx + wobble(), cy + wobble(), r, r * 0.96, P.treeDark);
  ellipse(ctx, cx - r * 0.06 + wobble(), cy - r * 0.08, r * 0.86, r * 0.82, P.tree);
  ellipse(ctx, cx - r * 0.22, cy - r * 0.24, r * 0.55, r * 0.5, P.treeMid);
  ellipse(ctx, cx - r * 0.32, cy - r * 0.36, r * 0.26, r * 0.22, P.treeLight);
  ctx.fillStyle = 'rgba(20, 45, 25, 0.35)';
  for (let i = 0; i < 4; i += 1) {
    const a = rand() * Math.PI * 2;
    const d = r * (0.3 + rand() * 0.45);
    ellipse(ctx, cx + Math.cos(a) * d, cy + Math.sin(a) * d, r * 0.12, r * 0.1, 'rgba(20, 45, 25, 0.35)');
  }
};

const rock = (ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, rand: () => number): void => {
  ellipse(ctx, cx + r * 0.15, cy + r * 0.35, r * 0.98, r * 0.62, P.shadow);
  const points = 8;
  ctx.beginPath();
  for (let i = 0; i < points; i += 1) {
    const a = (i / points) * Math.PI * 2;
    const rr = r * (0.82 + rand() * 0.2);
    const x = cx + Math.cos(a) * rr;
    const y = cy + Math.sin(a) * rr * 0.78;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = P.rock;
  ctx.fill();
  ctx.lineWidth = r * 0.1;
  ctx.strokeStyle = P.rockDark;
  ctx.stroke();
  ellipse(ctx, cx - r * 0.2, cy - r * 0.22, r * 0.42, r * 0.24, P.rockLight);
  if (rand() < 0.5) ellipse(ctx, cx + r * 0.3, cy - r * 0.05, r * 0.18, r * 0.12, '#7f9a5c');
};

/**
 * The static ground layer: grass, paths, banks and water depth, trees and
 * rocks. Bridges, logs, the lodge and everything that moves are separate.
 */
export const paintTerrain = (manifest: DailyManifest): HTMLCanvasElement => {
  const n = manifest.world.widthTiles;
  const T = TILE_PX;
  const [c, ctx] = canvas(n * T, n * T);
  const tiles = manifest.world.tiles;
  const rand = rng(manifest.seed ^ 0x9e3779b9);
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= n || y >= n ? Tile.TREE : tiles[y * n + x]!);
  const isWater = (x: number, y: number): boolean => at(x, y) === Tile.WATER;

  // Grass with gentle per-tile variation and blades.
  ctx.fillStyle = P.grass;
  ctx.fillRect(0, 0, n * T, n * T);
  for (let i = 0; i < 70; i += 1) {
    const x = rand() * n * T;
    const y = rand() * n * T;
    const r = T * (1.2 + rand() * 2.8);
    const light = rand() < 0.5;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, light ? 'rgba(220, 240, 150, 0.16)' : 'rgba(40, 80, 30, 0.13)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  ctx.lineCap = 'round';
  for (let i = 0; i < n * n * 3; i += 1) {
    const x = rand() * n * T;
    const y = rand() * n * T;
    ctx.strokeStyle = rand() < 0.5 ? P.grassDark : P.grassLight;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + (rand() - 0.5) * 4, y - 4 - rand() * 4);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  // Grass tufts: small fans of darker blades, kept faint so paths and logs stay the clearest marks.
  for (let i = 0; i < 90; i += 1) {
    const tx = Math.floor(rand() * n);
    const ty = Math.floor(rand() * n);
    if (at(tx, ty) !== Tile.GRASS) continue;
    const x = tx * T + 8 + rand() * (T - 16);
    const y = ty * T + 12 + rand() * (T - 18);
    ctx.strokeStyle = rand() < 0.5 ? 'rgba(62, 110, 52, 0.75)' : 'rgba(84, 132, 62, 0.75)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    for (let k = -2; k <= 2; k += 1) {
      ctx.beginPath();
      ctx.moveTo(x + k * 1.6, y);
      ctx.quadraticCurveTo(x + k * 2.6, y - 5, x + k * 3.6, y - 8 - rand() * 3);
      ctx.stroke();
    }
  }
  // A few flowers in open grass.
  for (let i = 0; i < 46; i += 1) {
    const tx = Math.floor(rand() * n);
    const ty = Math.floor(rand() * n);
    if (at(tx, ty) !== Tile.GRASS) continue;
    const x = tx * T + 10 + rand() * (T - 20);
    const y = ty * T + 10 + rand() * (T - 20);
    const pick = rand();
    const petal = pick < 0.4 ? '#fff6e3' : pick < 0.75 ? '#f6d36b' : '#f2a58a';
    for (let k = 0; k < 4; k += 1) ellipse(ctx, x + Math.cos(k * 1.57) * 2.4, y + Math.sin(k * 1.57) * 2.4, 2, 2, petal);
    ellipse(ctx, x, y, 1.6, 1.6, '#d6862a');
  }

  // Paths: worn earth with a darker rim where they meet grass.
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (at(x, y) !== Tile.PATH) continue;
      ctx.fillStyle = P.path;
      ctx.fillRect(x * T - 1, y * T - 1, T + 2, T + 2);
    }
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (at(x, y) !== Tile.PATH) continue;
      // Worn, lighter patches where feet pass most.
      for (let k = 0; k < 3; k += 1) {
        ellipse(ctx, x * T + 10 + rand() * (T - 20), y * T + 12 + rand() * (T - 24), 6 + rand() * 9, 3 + rand() * 4, 'rgba(240, 214, 165, 0.55)', rand() * Math.PI);
      }
      ctx.fillStyle = P.pathEdge;
      const edge = 4;
      if (at(x, y - 1) !== Tile.PATH) ctx.fillRect(x * T, y * T, T, edge);
      if (at(x, y + 1) !== Tile.PATH) ctx.fillRect(x * T, (y + 1) * T - edge, T, edge);
      if (at(x - 1, y) !== Tile.PATH) ctx.fillRect(x * T, y * T, edge, T);
      if (at(x + 1, y) !== Tile.PATH) ctx.fillRect((x + 1) * T - edge, y * T, edge, T);
      for (let k = 0; k < 3; k += 1) ellipse(ctx, x * T + 8 + rand() * (T - 16), y * T + 8 + rand() * (T - 16), 2.2, 1.6, '#a98a66');
    }
  }

  // Water: sandy banks, depth shading, a dark lip and foam at the edge.
  const depth = waterDepth(tiles, n);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      const bank = 7;
      ctx.fillStyle = P.bank;
      if (!isWater(x, y - 1)) ctx.fillRect(x * T - 3, y * T - bank, T + 6, bank + 2);
      if (!isWater(x, y + 1)) ctx.fillRect(x * T - 3, (y + 1) * T - 2, T + 6, bank + 2);
      if (!isWater(x - 1, y)) ctx.fillRect(x * T - bank, y * T - 3, bank + 2, T + 6);
      if (!isWater(x + 1, y)) ctx.fillRect((x + 1) * T - 2, y * T - 3, bank + 2, T + 6);
    }
  }
  // Shoreline pebbles on the sandy banks.
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      const edges: [boolean, number, number, number, number][] = [
        [!isWater(x, y - 1), x * T, y * T - 4, T, 0],
        [!isWater(x, y + 1), x * T, (y + 1) * T + 3, T, 0],
        [!isWater(x - 1, y), x * T - 4, y * T, 0, T],
        [!isWater(x + 1, y), (x + 1) * T + 3, y * T, 0, T],
      ];
      for (const [land, x0, y0, dx, dy] of edges) {
        if (!land || rand() < 0.35) continue;
        for (let k = 0; k < 2; k += 1) {
          const t = 0.15 + rand() * 0.7;
          const r = 1.8 + rand() * 1.6;
          ellipse(ctx, x0 + dx * t + 0.6, y0 + dy * t + 0.8, r, r * 0.8, 'rgba(70, 60, 45, 0.35)');
          ellipse(ctx, x0 + dx * t, y0 + dy * t, r, r * 0.8, rand() < 0.5 ? '#a7a294' : '#c2bcac');
        }
      }
    }
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      const d = Math.min(3, depth[y * n + x]!);
      ctx.fillStyle = d <= 2 ? '#2f80a8' : P.waterDeep;
      ctx.fillRect(x * T, y * T, T, T);
    }
  }
  // Shallows: lighter water fading out from every bank.
  const shallow = 24;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      const sides: [boolean, number, number, number, number][] = [
        [!isWater(x, y - 1), x * T, y * T, x * T, y * T + shallow],
        [!isWater(x, y + 1), x * T, (y + 1) * T, x * T, (y + 1) * T - shallow],
        [!isWater(x - 1, y), x * T, y * T, x * T + shallow, y * T],
        [!isWater(x + 1, y), (x + 1) * T, y * T, (x + 1) * T - shallow, y * T],
      ];
      for (const [land, x0, y0, x1, y1] of sides) {
        if (!land) continue;
        const g = ctx.createLinearGradient(x0, y0, x1, y1);
        g.addColorStop(0, 'rgba(120, 200, 222, 0.6)');
        g.addColorStop(1, 'rgba(120, 200, 222, 0)');
        ctx.fillStyle = g;
        ctx.fillRect(x * T, y * T, T, T);
      }
      // Glints.
      for (let k = 0; k < 2; k += 1) {
        if (rand() < 0.5) continue;
        ctx.strokeStyle = 'rgba(200, 235, 245, 0.35)';
        ctx.lineWidth = 2;
        const gx = x * T + 8 + rand() * (T - 24);
        const gy = y * T + 10 + rand() * (T - 20);
        ctx.beginPath();
        ctx.moveTo(gx, gy);
        ctx.lineTo(gx + 8 + rand() * 6, gy);
        ctx.stroke();
      }
    }
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!isWater(x, y)) continue;
      const edgeW = 4;
      ctx.fillStyle = 'rgba(25, 70, 95, 0.6)';
      if (!isWater(x, y - 1)) ctx.fillRect(x * T, y * T, T, edgeW);
      if (!isWater(x - 1, y)) ctx.fillRect(x * T, y * T, edgeW, T);
      if (!isWater(x + 1, y)) ctx.fillRect((x + 1) * T - edgeW, y * T, edgeW, T);
      if (!isWater(x, y + 1)) ctx.fillRect(x * T, (y + 1) * T - edgeW, T, edgeW);
      ctx.fillStyle = P.foam;
      ctx.globalAlpha = 0.75;
      const f = 2.5;
      if (!isWater(x, y - 1)) ctx.fillRect(x * T, y * T + edgeW, T, f);
      if (!isWater(x - 1, y)) ctx.fillRect(x * T + edgeW, y * T, f, T);
      if (!isWater(x + 1, y)) ctx.fillRect((x + 1) * T - edgeW - f, y * T, f, T);
      if (!isWater(x, y + 1)) ctx.fillRect(x * T, (y + 1) * T - edgeW - f, T, f);
      ctx.globalAlpha = 1;
    }
  }

  // Blockers last so their shadows fall over grass and banks.
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const t = at(x, y);
      if (t === Tile.TREE) tree(ctx, x * T + T / 2, y * T + T / 2, T * (0.5 + rand() * 0.08), rand);
      else if (t === Tile.ROCK) rock(ctx, x * T + T / 2, y * T + T / 2, T * 0.4, rand);
    }
  }
  return c;
};

/** Positions (texture px) for drifting ripple highlights on open water. */
export const ripplePoints = (manifest: DailyManifest): { x: number; y: number; phase: number }[] => {
  const n = manifest.world.widthTiles;
  const rand = rng(manifest.seed ^ 0x51ed27);
  const bridgeCells = new Set(manifest.bridges.flatMap((b) => b.cells));
  const out: { x: number; y: number; phase: number }[] = [];
  manifest.world.tiles.forEach((tile, i) => {
    if (tile !== Tile.WATER || bridgeCells.has(i) || rand() > 0.55) return;
    out.push({ x: (i % n) * TILE_PX + 14 + rand() * (TILE_PX - 28), y: Math.floor(i / n) * TILE_PX + 14 + rand() * (TILE_PX - 28), phase: rand() * Math.PI * 2 });
  });
  return out;
};

// ------------------------------------------------------------------ props

/** A short log lying on the ground or riding in the train (faces east). */
export const paintLog = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(46, 26);
  ellipse(ctx, 24, 18, 20, 6, 'rgba(30, 40, 20, 0.3)');
  roundRect(ctx, 3, 5, 38, 14, 7);
  ctx.fillStyle = '#9a5a26';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(58, 35, 19, 0.55)';
  ctx.lineWidth = 1.4;
  for (const y of [9, 12.5, 15.5]) {
    ctx.beginPath();
    ctx.moveTo(8, y);
    ctx.lineTo(32, y + (y === 12.5 ? 0.5 : 0));
    ctx.stroke();
  }
  ellipse(ctx, 36, 12, 5, 7, '#e3b27a');
  ctx.strokeStyle = P.woodDeep;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.ellipse(36, 12, 5, 7, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = '#c48a52';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.ellipse(36, 12, 2.5, 3.6, 0, 0, Math.PI * 2);
  ctx.stroke();
  return c;
};

/** The beaver from above, facing east. Two walk frames swap paw positions. */
export const paintBeaver = (frame: 0 | 1): HTMLCanvasElement => {
  const [c, ctx] = canvas(72, 72);
  const cx = 38;
  const cy = 36;
  const swing = frame === 0 ? 4 : -4;
  ellipse(ctx, cx - 2, cy + 5, 25, 15, 'rgba(30, 40, 20, 0.28)');
  // Tail: a flat paddle with crosshatching.
  ellipse(ctx, cx - 25, cy, 12, 8.5, '#3f2412');
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx - 25, cy, 12, 8.5, 0, 0, Math.PI * 2);
  ctx.clip();
  ctx.strokeStyle = 'rgba(120, 80, 45, 0.6)';
  ctx.lineWidth = 1;
  for (let k = -14; k <= 14; k += 4) {
    ctx.beginPath();
    ctx.moveTo(cx - 37, cy + k);
    ctx.lineTo(cx - 13, cy + k + 8);
    ctx.moveTo(cx - 37, cy + k + 8);
    ctx.lineTo(cx - 13, cy + k);
    ctx.stroke();
  }
  ctx.restore();
  // Paws.
  const paw = (x: number, y: number): void => ellipse(ctx, x, y, 4.2, 3.4, '#3a2313');
  paw(cx - 8 + swing, cy - 12.5);
  paw(cx - 8 - swing, cy + 12.5);
  paw(cx + 10 - swing, cy - 11);
  paw(cx + 10 + swing, cy + 11);
  // Body with an outline for a clear silhouette on grass and path.
  ctx.beginPath();
  ctx.ellipse(cx, cy, 17, 12.5, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#8a5a32';
  ctx.fill();
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  ellipse(ctx, cx - 3, cy - 2, 11, 6.5, '#a06a3c');
  // Head.
  ctx.beginPath();
  ctx.ellipse(cx + 16, cy, 10, 9, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#9b6638';
  ctx.fill();
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  ellipse(ctx, cx + 11, cy - 8.5, 3.2, 3.2, P.woodDark);
  ellipse(ctx, cx + 11, cy + 8.5, 3.2, 3.2, P.woodDark);
  ellipse(ctx, cx + 22, cy, 5.5, 5, '#e3b27a');
  ellipse(ctx, cx + 18.5, cy - 4.4, 1.9, 1.9, P.ink);
  ellipse(ctx, cx + 18.5, cy + 4.4, 1.9, 1.9, P.ink);
  ellipse(ctx, cx + 19, cy - 5, 0.7, 0.7, '#fff');
  ellipse(ctx, cx + 19, cy + 3.8, 0.7, 0.7, '#fff');
  ellipse(ctx, cx + 26.5, cy, 2.6, 2.2, P.ink);
  return c;
};

/** The lodge: a log cabin in 3/4 view, anchored at its door (bottom centre). */
export const LODGE_SIZE = { w: 136, h: 124, anchorY: 108 };
export const paintLodge = (): HTMLCanvasElement => {
  const { w, h } = LODGE_SIZE;
  const [c, ctx] = canvas(w, h);
  const mid = w / 2;
  ellipse(ctx, mid + 6, 108, 58, 13, 'rgba(30, 40, 20, 0.35)');
  // Chimney.
  roundRect(ctx, mid + 24, 14, 16, 34, 3);
  ctx.fillStyle = '#8f918a';
  ctx.fill();
  ctx.strokeStyle = '#5c5e58';
  ctx.lineWidth = 2;
  ctx.stroke();
  // Log walls.
  const wallTop = 58;
  const wallBottom = 104;
  for (let y = wallTop, k = 0; y < wallBottom; y += 9, k += 1) {
    roundRect(ctx, mid - 50, y, 100, 9.5, 4.5);
    ctx.fillStyle = k % 2 === 0 ? '#9a6236' : '#8a5530';
    ctx.fill();
    ctx.strokeStyle = P.woodDeep;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ellipse(ctx, mid - 50, y + 4.75, 4, 4.5, '#e3b27a');
    ellipse(ctx, mid + 50, y + 4.75, 4, 4.5, '#e3b27a');
  }
  // Roof.
  ctx.beginPath();
  ctx.moveTo(mid - 62, 64);
  ctx.lineTo(mid, 18);
  ctx.lineTo(mid + 62, 64);
  ctx.closePath();
  ctx.fillStyle = '#6b3f22';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  ctx.save();
  ctx.clip();
  ctx.strokeStyle = 'rgba(40, 22, 10, 0.55)';
  ctx.lineWidth = 2;
  for (let y = 28; y < 66; y += 8) {
    ctx.beginPath();
    ctx.moveTo(mid - 70, y);
    ctx.lineTo(mid + 70, y);
    ctx.stroke();
  }
  ctx.restore();
  ellipse(ctx, mid - 14, 40, 10, 4, 'rgba(255, 220, 160, 0.18)');
  // Door and lit window.
  roundRect(ctx, mid - 12, 76, 24, 28, [11, 11, 2, 2]);
  ctx.fillStyle = '#2b1a0e';
  ctx.fill();
  ellipse(ctx, mid + 6, 91, 1.6, 1.6, P.gold);
  roundRect(ctx, mid + 22, 72, 18, 15, 3);
  ctx.fillStyle = '#f6c36b';
  ctx.fill();
  ctx.strokeStyle = P.woodDeep;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(mid + 31, 72);
  ctx.lineTo(mid + 31, 87);
  ctx.moveTo(mid + 22, 79.5);
  ctx.lineTo(mid + 40, 79.5);
  ctx.stroke();
  return c;
};

/** A bridge's footprint in texture pixels, and whether it runs east-west. */
export const bridgeBox = (bridge: BridgeSpec, n = WORLD_TILES): { x: number; y: number; w: number; h: number; horizontal: boolean } => {
  const xs = bridge.cells.map((cell) => cell % n);
  const ys = bridge.cells.map((cell) => Math.floor(cell / n));
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = (Math.max(...xs) - minX + 1) * TILE_PX;
  const h = (Math.max(...ys) - minY + 1) * TILE_PX;
  return { x: minX * TILE_PX, y: minY * TILE_PX, w, h, horizontal: w >= h };
};

/**
 * Planks across the gap with rails along both sides. The deck is painted
 * running east-west; vertical bridges rotate the image. `length` is the span
 * in pixels along the crossing, `width` one tile.
 */
export const paintBridgeDeck = (length: number): HTMLCanvasElement => {
  const width = TILE_PX;
  const over = 10;
  const [c, ctx] = canvas(length + over * 2, width);
  const plankW = 9;
  ctx.fillStyle = 'rgba(20, 40, 50, 0.35)';
  ctx.fillRect(over - 2, 14, length + 4, width - 22);
  for (let x = over - 6, k = 0; x < length + over + 6; x += plankW + 1, k += 1) {
    roundRect(ctx, x, 9, plankW, width - 18, 2);
    ctx.fillStyle = k % 3 === 0 ? '#b07a45' : k % 3 === 1 ? '#c08a52' : '#a8723f';
    ctx.fill();
    ctx.strokeStyle = P.woodDeep;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  for (const y of [7, width - 11]) {
    roundRect(ctx, over - 8, y, length + 16, 5, 2.5);
    ctx.fillStyle = P.woodDark;
    ctx.fill();
    ctx.strokeStyle = P.woodDeep;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    for (let x = over - 6; x <= length + over + 6; x += Math.max(24, length / 3)) ellipse(ctx, x, y + 2.5, 3.6, 3.6, P.woodDeep);
  }
  return c;
};

/** The cost badge: a cream coin with a log and the number (never colour alone). */
export const paintBadge = (cost: number): HTMLCanvasElement => {
  const [c, ctx] = canvas(64, 64);
  ellipse(ctx, 33, 35, 25, 25, 'rgba(30, 30, 20, 0.35)');
  ctx.beginPath();
  ctx.arc(32, 32, 25, 0, Math.PI * 2);
  ctx.fillStyle = P.cream;
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  roundRect(ctx, 12, 38, 22, 9, 4.5);
  ctx.fillStyle = '#9a5a26';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ellipse(ctx, 32, 42.5, 3, 4.5, '#e3b27a');
  ctx.fillStyle = P.ink;
  ctx.font = '800 30px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(cost), 36, 25);
  return c;
};

/** Anchor stake: a short post with a rope ring, marking where to stand to build. */
export const paintStake = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(28, 36);
  ellipse(ctx, 15, 31, 10, 4, 'rgba(30, 40, 20, 0.35)');
  roundRect(ctx, 9, 6, 10, 26, 3);
  ctx.fillStyle = P.wood;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  ellipse(ctx, 14, 7, 5, 2.6, P.woodLight);
  ctx.strokeStyle = '#e8d3a3';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(8, 15);
  ctx.lineTo(20, 17);
  ctx.stroke();
  return c;
};

// ------------------------------------------------------------------ effects

export const paintSpark = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(24, 24);
  ctx.translate(12, 12);
  ctx.fillStyle = '#fff3c4';
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const r = i % 2 === 0 ? 11 : 3.2;
    const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
    ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  ctx.closePath();
  ctx.fill();
  return c;
};

export const paintChip = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(12, 8);
  roundRect(ctx, 1, 1, 10, 5, 2);
  ctx.fillStyle = '#c48a52';
  ctx.fill();
  ctx.strokeStyle = P.woodDark;
  ctx.lineWidth = 1;
  ctx.stroke();
  return c;
};

export const paintPuff = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(32, 32);
  const g = ctx.createRadialGradient(16, 16, 1, 16, 16, 15);
  g.addColorStop(0, 'rgba(255, 246, 227, 0.95)');
  g.addColorStop(1, 'rgba(255, 246, 227, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 32, 32);
  return c;
};

export const paintRipple = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(36, 14);
  ctx.strokeStyle = 'rgba(220, 243, 248, 0.95)';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(4, 10);
  ctx.quadraticCurveTo(18, 2, 32, 10);
  ctx.stroke();
  return c;
};

/** A chevron pointing east, used to point home in the final seconds. */
export const paintArrow = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(40, 40);
  ctx.translate(20, 20);
  ctx.beginPath();
  ctx.moveTo(14, 0);
  ctx.lineTo(-8, -12);
  ctx.lineTo(-3, 0);
  ctx.lineTo(-8, 12);
  ctx.closePath();
  ctx.fillStyle = P.gold;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  return c;
};
