import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { Tile } from '../../shared/contracts/rules.ts';

/**
 * A small static picture of a challenge map, drawn from the manifest with
 * the 2D canvas (no Phaser, so the feed card stays light). Bridges are shown
 * with a dashed outline and their cost as a number, so they read without
 * colour.
 */

export const PREVIEW_COLORS = {
  grass: '#7fae5a',
  grassAlt: '#78a654',
  path: '#dcb57d',
  water: '#3d8db3',
  ripple: '#86c6dd',
  tree: '#2f5a37',
  treeLight: '#4f8a4a',
  rock: '#8f918a',
  rockLight: '#bfc0b6',
  bridge: '#fff6e3',
  wood: '#8a5a32',
  woodDark: '#5e3a1f',
  log: '#a8652c',
  logEnd: '#e3b27a',
  ink: '#2b1a0e',
} as const;

const C = PREVIEW_COLORS;

export type PreviewOptions = {
  /** Draw the beaver at its start position. */
  showStart?: boolean;
  /** Draw bridge cost badges (skip on tiny thumbnails). */
  showCosts?: boolean;
  /** Bridges drawn as built planks instead of a dashed, costed site. */
  openBridges?: ReadonlySet<string>;
};

const roundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void => {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
};

/** Draws `manifest` into `canvas` at `cssSize` CSS pixels square. */
export const drawMapPreview = (
  canvas: HTMLCanvasElement,
  manifest: DailyManifest,
  cssSize: number,
  options: PreviewOptions = {},
  dpr = Math.min(3, globalThis.devicePixelRatio || 1)
): void => {
  const n: number = manifest.world.widthTiles;
  const px = Math.max(1, Math.round(cssSize * dpr));
  canvas.width = px;
  canvas.height = px;
  canvas.style.width = `${cssSize}px`;
  canvas.style.height = `${cssSize}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const t = px / n;
  const unit = t / manifest.world.tileSizeUnits;
  const tiles = manifest.world.tiles;

  ctx.save();
  roundRect(ctx, 0, 0, px, px, px * 0.05);
  ctx.clip();

  // Ground, with a faint checker so open fields have texture.
  ctx.fillStyle = C.grass;
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = C.grassAlt;
  for (let y = 0; y < n; y += 1) {
    for (let x = (y % 2); x < n; x += 2) ctx.fillRect(x * t, y * t, t, t);
  }

  const bridgeCells = new Set(manifest.bridges.flatMap((bridge) => bridge.cells));
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i];
    const x = (i % n) * t;
    const y = Math.floor(i / n) * t;
    if (tile === Tile.PATH) {
      ctx.fillStyle = C.path;
      ctx.fillRect(x - 0.25, y - 0.25, t + 0.5, t + 0.5);
    } else if (tile === Tile.WATER) {
      ctx.fillStyle = C.water;
      ctx.fillRect(x - 0.25, y - 0.25, t + 0.5, t + 0.5);
      if (t >= 6 && !bridgeCells.has(i) && (i * 7) % 3 === 0) {
        ctx.strokeStyle = C.ripple;
        ctx.lineWidth = Math.max(1, t * 0.08);
        ctx.lineCap = 'round';
        ctx.beginPath();
        const oy = y + t * (0.35 + ((i * 13) % 5) * 0.08);
        ctx.moveTo(x + t * 0.2, oy);
        ctx.quadraticCurveTo(x + t * 0.5, oy - t * 0.12, x + t * 0.8, oy);
        ctx.stroke();
      }
    }
  }

  for (let i = 0; i < tiles.length; i += 1) {
    const cx = ((i % n) + 0.5) * t;
    const cy = (Math.floor(i / n) + 0.5) * t;
    if (tiles[i] === Tile.TREE) {
      ctx.fillStyle = C.tree;
      ctx.beginPath();
      ctx.arc(cx, cy, t * 0.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = C.treeLight;
      ctx.beginPath();
      ctx.arc(cx - t * 0.12, cy - t * 0.12, t * 0.24, 0, Math.PI * 2);
      ctx.fill();
    } else if (tiles[i] === Tile.ROCK) {
      ctx.fillStyle = C.rock;
      roundRect(ctx, cx - t * 0.42, cy - t * 0.36, t * 0.84, t * 0.72, t * 0.22);
      ctx.fill();
      ctx.fillStyle = C.rockLight;
      roundRect(ctx, cx - t * 0.26, cy - t * 0.26, t * 0.36, t * 0.22, t * 0.1);
      ctx.fill();
    }
  }

  // Closed bridges: dashed planks outline plus the cost.
  for (const bridge of manifest.bridges) {
    let minX = n, minY = n, maxX = 0, maxY = 0;
    for (const cell of bridge.cells) {
      minX = Math.min(minX, cell % n);
      maxX = Math.max(maxX, cell % n);
      minY = Math.min(minY, Math.floor(cell / n));
      maxY = Math.max(maxY, Math.floor(cell / n));
    }
    const bx = minX * t, by = minY * t, bw = (maxX - minX + 1) * t, bh = (maxY - minY + 1) * t;
    if (options.openBridges?.has(bridge.id)) {
      const horizontal = bw >= bh;
      ctx.fillStyle = C.wood;
      if (horizontal) ctx.fillRect(bx - t * 0.15, by + bh * 0.2, bw + t * 0.3, bh * 0.6);
      else ctx.fillRect(bx + bw * 0.2, by - t * 0.15, bw * 0.6, bh + t * 0.3);
      ctx.strokeStyle = C.woodDark;
      ctx.lineWidth = Math.max(1, t * 0.08);
      const step = Math.max(2, t * 0.28);
      ctx.beginPath();
      if (horizontal) for (let x = bx; x <= bx + bw; x += step) { ctx.moveTo(x, by + bh * 0.2); ctx.lineTo(x, by + bh * 0.8); }
      else for (let y = by; y <= by + bh; y += step) { ctx.moveTo(bx + bw * 0.2, y); ctx.lineTo(bx + bw * 0.8, y); }
      ctx.stroke();
      continue;
    }
    ctx.save();
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = C.bridge;
    ctx.fillRect(bx, by + bh * 0.18, bw, bh * 0.64);
    ctx.restore();
    ctx.strokeStyle = C.bridge;
    ctx.lineWidth = Math.max(1, t * 0.12);
    ctx.setLineDash([Math.max(2, t * 0.3), Math.max(1.5, t * 0.2)]);
    ctx.strokeRect(bx + ctx.lineWidth / 2, by + bh * 0.18, bw - ctx.lineWidth, bh * 0.64);
    ctx.setLineDash([]);
    if (options.showCosts !== false && t >= 4) {
      const r = Math.max(t * 0.62, 6 * dpr);
      const cx = bx + bw / 2;
      const cy = by - r * 0.35 < r ? by + bh + r * 0.9 : by - r * 0.35;
      ctx.fillStyle = C.bridge;
      ctx.strokeStyle = C.woodDark;
      ctx.lineWidth = Math.max(1, r * 0.18);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = C.ink;
      ctx.font = `700 ${Math.round(r * 1.25)}px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(bridge.cost), cx, cy + r * 0.06);
    }
  }

  // Logs: small capsules with a light cut end.
  manifest.logs.forEach((log, i) => {
    const x = log.positionX * unit;
    const y = log.positionY * unit;
    const len = t * 0.62;
    const thick = Math.max(1.5, t * 0.26);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(i % 3 === 0 ? -0.5 : i % 3 === 1 ? 0.15 : 0.7);
    ctx.fillStyle = C.log;
    roundRect(ctx, -len / 2, -thick / 2, len, thick, thick / 2);
    ctx.fill();
    ctx.fillStyle = C.logEnd;
    ctx.beginPath();
    ctx.ellipse(len / 2 - thick * 0.3, 0, thick * 0.3, thick * 0.45, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });

  // The lodge: a little cabin with a dotted banking ring.
  const lx = manifest.lodge.positionX * unit;
  const ly = manifest.lodge.positionY * unit;
  const ring = manifest.lodge.bankRadius * unit;
  ctx.strokeStyle = 'rgba(255, 246, 227, 0.85)';
  ctx.lineWidth = Math.max(1, t * 0.1);
  ctx.setLineDash([Math.max(1.5, t * 0.18), Math.max(1.5, t * 0.18)]);
  ctx.beginPath();
  ctx.arc(lx, ly, ring, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  const s = t * 0.9;
  ctx.fillStyle = C.wood;
  ctx.fillRect(lx - s * 0.7, ly - s * 0.15, s * 1.4, s * 0.85);
  ctx.fillStyle = C.woodDark;
  ctx.beginPath();
  ctx.moveTo(lx - s * 0.95, ly - s * 0.1);
  ctx.lineTo(lx, ly - s * 0.85);
  ctx.lineTo(lx + s * 0.95, ly - s * 0.1);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = C.ink;
  ctx.fillRect(lx - s * 0.16, ly + s * 0.25, s * 0.32, s * 0.45);

  if (options.showStart) {
    const sx = manifest.playerStart.positionX * unit;
    const sy = manifest.playerStart.positionY * unit;
    ctx.fillStyle = C.woodDark;
    ctx.strokeStyle = C.bridge;
    ctx.lineWidth = Math.max(1, t * 0.12);
    ctx.beginPath();
    ctx.arc(sx, sy, t * 0.36, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
};

/** A short text description of the map for screen readers. */
export const describeMap = (manifest: DailyManifest): string => {
  const bridges = manifest.bridges.map((b) => `${b.cost}-log bridge`).join(', ');
  return `Map of ${manifest.title}: ${manifest.logs.length} logs to collect${bridges ? `, ${bridges}` : ''}, a lodge to bank at.`;
};
