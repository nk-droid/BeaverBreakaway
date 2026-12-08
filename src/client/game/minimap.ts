import { drawMarker } from './art/rivals.ts';
import type { BridgeState } from '../../shared/contracts/engine.ts';
import type { BridgeSpec, DailyManifest } from '../../shared/contracts/manifest.ts';
import { Tile } from '../../shared/contracts/rules.ts';
import { h, icon } from '../shell/dom.ts';

/**
 * The mini-map (D-039): the whole world in a corner of a zoomed field, so a
 * phone keeps the full map's information while the camera follows the
 * beaver. A DOM canvas over the game, never a second render of the scene:
 *
 *  - the terrain (land, water, forest, rocks, paths) is painted once per size;
 *  - a marker layer (bridges, the bank ring and lodge, every log still on
 *    the ground) is repainted only when logs or bridges change;
 *  - the beavers and the visible-area rectangle are drawn over it at most
 *    `MINIMAP_HZ` times a second, and only when they moved.
 *
 * Every marker reads by shape as well as colour: logs are little logs, the
 * lodge is a house in a dashed ring, closed bridges are dashed with their
 * cost, open ones solid planks, beavers are discs with a nose pointing the
 * way they face (and a number when several share the map). A count of logs
 * left sits on the map, and its accessible name says the counts and the way
 * home in words.
 *
 * Generic for reuse: it takes logs, beavers (several, with per-slot colours)
 * and bridge states in world units, so the live client can feed it from its
 * own state. Tapping toggles a larger view; it never takes focus, so Space
 * still builds, and it sits in the field, never over the stick or buttons.
 */

export const MINIMAP_HZ = 15;

export const MINI_COLORS = {
  grass: '#86b35f',
  grassEdge: '#79a755',
  path: '#d9b47c',
  water: '#2f7fae',
  waterLight: '#58a6c9',
  forest: '#2b5233',
  rock: '#9a9b92',
  cream: '#fff6e3',
  ink: '#2b1a0e',
  wood: '#8a5a32',
  woodDark: '#5e3a1f',
  log: '#b06a2c',
  logEnd: '#efc68d',
  self: '#f6b94f',
  view: '#fff6e3',
} as const;


/** World units, as the engines use them (1,024 per tile). */
export type MiniMapLog = { x: number; y: number; id?: string };
export type MiniMapBeaver = {
  x: number;
  y: number;
  /** Engine facing, 0-255 (0 east, 64 south). */
  facing: number;
  /**
   * A live slot (D-037): drawn as the slot's own marker (its colour and
   * shape, src/client/game/art/rivals.ts) so beavers never differ by colour alone.
   */
  slot?: number;
  color?: string;
  /** Shown inside the marker on larger maps (a slot number). */
  label?: string;
  /** The player's own beaver: drawn largest, and the one "the way home" is measured from. */
  self?: boolean;
};
export type MiniMapRect = { x: number; y: number; width: number; height: number };

export type MiniMapSummary = {
  logs: number;
  /** Compass word from the player's beaver to the lodge, "here" inside the bank ring, null without a beaver. */
  home: string | null;
  /** Costs of the bridges not yet built. */
  closedBridges: number[];
  beavers: number;
};

const WORDS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'] as const;

/** The eight-way compass word for a direction on screen (y grows south). */
export const compassWord = (dx: number, dy: number): string => {
  const index = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
  return WORDS[((index % 8) + 8) % 8]!;
};

/** The map's accessible name, e.g. "Map: 14 logs left, home to the south-west, a bridge to build for 3 logs". */
export const describeMiniMap = (s: MiniMapSummary): string => {
  const parts = [`${s.logs} ${s.logs === 1 ? 'log' : 'logs'} left`];
  if (s.home === 'here') parts.push('you are home');
  else if (s.home) parts.push(`home to the ${s.home}`);
  if (s.closedBridges.length === 1) parts.push(`a bridge to build for ${s.closedBridges[0]} logs`);
  else if (s.closedBridges.length > 1) parts.push(`${s.closedBridges.length} bridges to build`);
  if (s.beavers > 1) parts.push(`${s.beavers} beavers`);
  return `Map: ${parts.join(', ')}`;
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The map's edge in CSS px for a field of `width` x `height`, collapsed or enlarged. */
export const miniMapSize = (width: number, height: number, expanded = false): number => {
  const short = Math.max(1, Math.min(width, height));
  const normal = Math.round(clamp(short * 0.3, 92, 150));
  const size = expanded ? Math.round(clamp(short * 0.56, normal * 1.4, 280)) : normal;
  return Math.max(48, Math.min(size, Math.floor(short - 16)));
};

/** Inset of the map from the field's top-right corner (CSS px). */
export const MINIMAP_INSET = 8;
/** The logs-left tab hangs this far below the map (CSS px). */
export const MINIMAP_TAB = 18;

type BridgeBox = { spec: BridgeSpec; x: number; y: number; w: number; h: number; horizontal: boolean };

const bridgeBoxes = (manifest: DailyManifest): BridgeBox[] => {
  const n: number = manifest.world.widthTiles;
  return manifest.bridges.map((spec) => {
    const xs = spec.cells.map((c) => c % n);
    const ys = spec.cells.map((c) => Math.floor(c / n));
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const w = Math.max(...xs) - x + 1;
    const h = Math.max(...ys) - y + 1;
    return { spec, x, y, w, h, horizontal: w >= h };
  });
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

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export type MiniMapOptions = {
  /** Overrides the accessible name. */
  describe?: (summary: MiniMapSummary) => string;
  pixelRatio?: () => number;
  topInset?: () => number;
  bottomInset?: () => number;
};

export class MiniMap {
  /** Append this inside the field (it positions itself in the top-right corner). */
  readonly el: HTMLButtonElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly countEl: HTMLElement;
  private readonly manifest: DailyManifest;
  private readonly options: MiniMapOptions;
  private readonly boxes: BridgeBox[];
  private readonly worldUnits: number;
  private terrain: HTMLCanvasElement | null = null;
  private markers: HTMLCanvasElement | null = null;
  private logs: readonly MiniMapLog[];
  private bridges: Readonly<Record<string, BridgeState>> = {};
  private bridgeKey = '';
  private beavers: readonly MiniMapBeaver[] = [];
  private view: MiniMapRect | null = null;
  private field = { width: 0, height: 0 };
  private topInset = 0;
  private bottomInset = 0;
  private shown = false;
  private isExpanded = false;
  private size = 0;
  private px = 0;
  private markersDirty = true;
  private dynamicDirty = true;
  private lastDraw = -Infinity;
  private lastLabel = -Infinity;
  private label = '';
  private labelDirty = false;
  private under = false;
  private readonly onKey: (event: KeyboardEvent) => void;

  constructor(manifest: DailyManifest, options: MiniMapOptions = {}) {
    this.manifest = manifest;
    this.options = options;
    this.boxes = bridgeBoxes(manifest);
    this.worldUnits = manifest.world.widthTiles * manifest.world.tileSizeUnits;
    this.logs = manifest.logs.map((log) => ({ x: log.positionX, y: log.positionY, id: log.id }));
    this.canvas = h('canvas', { class: 'minimap-canvas', attrs: { 'aria-hidden': 'true' } });
    const value = h('b', { text: String(this.logs.length) });
    this.countEl = value;
    this.el = h(
      'button',
      { class: 'minimap', hidden: true, attrs: { tabindex: '-1', 'aria-expanded': 'false' }, data: { logs: String(this.logs.length), expanded: 'false' } },
      this.canvas,
      h('span', { class: 'minimap-count', attrs: { 'aria-hidden': 'true' } }, icon('log'), value, h('span', { text: 'left' }))
    );
    // Never take focus (Space must keep building); a tap or click toggles the larger view.
    this.el.addEventListener('mousedown', (event) => event.preventDefault());
    this.el.addEventListener('click', (event) => {
      event.preventDefault();
      this.toggle();
    });
    this.onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyM' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || !this.shown) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      this.toggle();
    };
    window.addEventListener('keydown', this.onKey);
    this.updateLabel();
  }

  get expanded(): boolean {
    return this.isExpanded;
  }

  get visible(): boolean {
    return this.shown;
  }

  /** The map's box in field CSS px (top-right corner, with its count tab below), or null while hidden. */
  get rect(): { x: number; y: number; width: number; height: number } | null {
    if (!this.shown) return null;
    return { x: this.field.width - MINIMAP_INSET - this.size, y: this.topInset + MINIMAP_INSET, width: this.size, height: this.size + MINIMAP_TAB };
  }

  /** Lays the map out for a field of `width` x `height` CSS px; `show` false hides it. */
  layout(width: number, height: number, show: boolean): void {
    this.field = { width, height };
    this.topInset = this.options.topInset?.() ?? 0;
    this.bottomInset = this.options.bottomInset?.() ?? 0;
    this.el.style.top = `${this.topInset + MINIMAP_INSET}px`;
    this.shown = show;
    this.el.hidden = !show;
    if (!show) return;
    this.resizeCanvas();
  }

  toggle(): void {
    this.isExpanded = !this.isExpanded;
    this.el.dataset.expanded = String(this.isExpanded);
    this.el.setAttribute('aria-expanded', String(this.isExpanded));
    if (this.shown) this.resizeCanvas();
  }

  /** Logs still on the ground (world units); repaints the marker layer. */
  setLogs(logs: readonly MiniMapLog[]): void {
    this.logs = logs;
    this.el.dataset.logs = String(logs.length);
    this.countEl.textContent = String(logs.length);
    this.markersDirty = true;
    this.labelDirty = true;
  }

  /** Bridge states by ID; repaints the marker layer only when one changed. */
  setBridges(states: Readonly<Record<string, BridgeState>>): void {
    const key = this.boxes.map((b) => states[b.spec.id] ?? 'CLOSED').join('|');
    if (key === this.bridgeKey) return;
    this.bridgeKey = key;
    this.bridges = { ...states };
    this.markersDirty = true;
    this.labelDirty = true;
  }

  setBeavers(beavers: readonly MiniMapBeaver[]): void {
    const same =
      beavers.length === this.beavers.length &&
      beavers.every((b, i) => {
        const o = this.beavers[i]!;
        return Math.abs(b.x - o.x) < 1 && Math.abs(b.y - o.y) < 1 && b.facing === o.facing && b.color === o.color && b.slot === o.slot;
      });
    if (same) return;
    this.beavers = beavers.map((b) => ({ ...b }));
    this.dynamicDirty = true;
    this.labelDirty = true;
  }

  /** The camera's visible area (world units), or null to hide the rectangle. */
  setView(view: MiniMapRect | null): void {
    const o = this.view;
    if (o && view && Math.abs(o.x - view.x) < 1 && Math.abs(o.y - view.y) < 1 && Math.abs(o.width - view.width) < 1 && Math.abs(o.height - view.height) < 1) return;
    if (o === view) return;
    this.view = view ? { ...view } : null;
    this.dynamicDirty = true;
  }

  /**
   * A point in field CSS px that must stay visible (the player's beaver):
   * while it is under the map, the map fades.
   */
  setFocus(point: { x: number; y: number } | null): void {
    const r = this.rect;
    const margin = 14;
    const under = !!(r && point && point.x > r.x - margin && point.y < r.y + r.height + margin);
    if (under === this.under) return;
    this.under = under;
    this.el.dataset.under = String(under);
  }

  /** Call once per rendered frame: repaints what changed, at most `MINIMAP_HZ` times a second. */
  frame(nowMs: number): void {
    if (!this.shown || this.px === 0) return;
    if (this.labelDirty && nowMs - this.lastLabel >= 250) {
      this.lastLabel = nowMs;
      this.labelDirty = false;
      this.updateLabel();
    }
    if (this.markersDirty) {
      this.paintMarkers();
      this.markersDirty = false;
      this.dynamicDirty = true;
    } else if (!this.dynamicDirty || nowMs - this.lastDraw < 1000 / MINIMAP_HZ) {
      return;
    }
    this.lastDraw = nowMs;
    this.dynamicDirty = false;
    this.paintDynamic();
  }

  destroy(): void {
    window.removeEventListener('keydown', this.onKey);
    this.el.remove();
  }

  // ---------------------------------------------------------------- painting

  private ratio(): number {
    return Math.min(3, Math.max(1, this.options.pixelRatio?.() ?? (globalThis.devicePixelRatio || 1)));
  }

  private resizeCanvas(): void {
    const height = this.field.height - this.topInset - this.bottomInset - (this.topInset > 0 ? MINIMAP_TAB : 0);
    const size = miniMapSize(this.field.width, height, this.isExpanded);
    const px = Math.max(1, Math.round(size * this.ratio()));
    this.el.style.setProperty('--map', `${size}px`);
    if (size === this.size && px === this.px) return;
    this.size = size;
    this.px = px;
    this.canvas.width = px;
    this.canvas.height = px;
    this.terrain = null;
    this.markers = null;
    this.markersDirty = true;
    this.dynamicDirty = true;
  }

  /** Device px per world unit, and per CSS px of marker size. */
  private scales(): { u: number; m: number } {
    const m = this.ratio() * clamp(this.size / 110, 0.9, 1.45);
    return { u: this.px / this.worldUnits, m };
  }

  private offscreen(): [HTMLCanvasElement, CanvasRenderingContext2D] {
    const c = document.createElement('canvas');
    c.width = this.px;
    c.height = this.px;
    return [c, c.getContext('2d')!];
  }

  private paintTerrain(): HTMLCanvasElement {
    const [c, ctx] = this.offscreen();
    const n: number = this.manifest.world.widthTiles;
    const t = this.px / n;
    const tiles = this.manifest.world.tiles;
    const C = MINI_COLORS;
    ctx.fillStyle = C.grass;
    ctx.fillRect(0, 0, this.px, this.px);
    const fills: Record<number, string> = { [Tile.PATH]: C.path, [Tile.WATER]: C.water, [Tile.TREE]: C.forest, [Tile.ROCK]: C.rock };
    for (let i = 0; i < tiles.length; i += 1) {
      const fill = fills[tiles[i]!];
      if (!fill) continue;
      const x = (i % n) * t;
      const y = Math.floor(i / n) * t;
      ctx.fillStyle = fill;
      if (tiles[i] === Tile.ROCK) {
        roundRect(ctx, x + t * 0.12, y + t * 0.12, t * 0.76, t * 0.76, t * 0.3);
        ctx.fill();
      } else {
        ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(t) + 1, Math.ceil(t) + 1);
      }
    }
    // A lighter edge where water meets land keeps the river readable at a glance.
    ctx.strokeStyle = C.waterLight;
    ctx.lineWidth = Math.max(1, t * 0.14);
    for (let i = 0; i < tiles.length; i += 1) {
      if (tiles[i] !== Tile.WATER) continue;
      const tx = i % n;
      const ty = Math.floor(i / n);
      const land = (dx: number, dy: number): boolean => {
        const x = tx + dx;
        const y = ty + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) return false;
        const tile = tiles[y * n + x];
        return tile !== Tile.WATER;
      };
      const edge = (x0: number, y0: number, x1: number, y1: number): void => {
        ctx.moveTo(x0 * t, y0 * t);
        ctx.lineTo(x1 * t, y1 * t);
      };
      ctx.beginPath();
      if (land(-1, 0)) edge(tx, ty, tx, ty + 1);
      if (land(1, 0)) edge(tx + 1, ty, tx + 1, ty + 1);
      if (land(0, -1)) edge(tx, ty, tx + 1, ty);
      if (land(0, 1)) edge(tx, ty + 1, tx + 1, ty + 1);
      ctx.stroke();
    }
    return c;
  }

  private paintMarkers(): void {
    this.terrain ??= this.paintTerrain();
    const [c, ctx] = this.markers ? [this.markers, this.markers.getContext('2d')!] : this.offscreen();
    this.markers = c;
    const { u, m } = this.scales();
    const t = this.px / this.manifest.world.widthTiles;
    const C = MINI_COLORS;
    ctx.clearRect(0, 0, this.px, this.px);
    ctx.drawImage(this.terrain, 0, 0);

    // Bridges: dashed and see-through while closed, half planked while building, solid planks when open.
    for (const box of this.boxes) {
      const state = this.bridges[box.spec.id] ?? 'CLOSED';
      const x = box.x * t;
      const y = box.y * t;
      const w = box.w * t;
      const hh = box.h * t;
      const band = box.horizontal ? { x: x - t * 0.1, y: y + hh * 0.18, w: w + t * 0.2, h: hh * 0.64 } : { x: x + w * 0.18, y: y - t * 0.1, w: w * 0.64, h: hh + t * 0.2 };
      if (state === 'OPEN' || state === 'BUILDING') {
        const shown = state === 'OPEN' ? 1 : 0.5;
        ctx.fillStyle = C.wood;
        const bw = box.horizontal ? band.w * shown : band.w;
        const bh = box.horizontal ? band.h : band.h * shown;
        ctx.fillRect(band.x, band.y, bw, bh);
        ctx.strokeStyle = C.ink;
        ctx.lineWidth = Math.max(1, m * 0.9);
        ctx.strokeRect(band.x, band.y, bw, bh);
        ctx.strokeStyle = C.woodDark;
        ctx.beginPath();
        const step = Math.max(2.5 * m, t * 0.3);
        if (box.horizontal) {
          for (let px = band.x + step; px < band.x + bw; px += step) {
            ctx.moveTo(px, band.y);
            ctx.lineTo(px, band.y + bh);
          }
        } else {
          for (let py = band.y + step; py < band.y + bh; py += step) {
            ctx.moveTo(band.x, py);
            ctx.lineTo(band.x + bw, py);
          }
        }
        ctx.stroke();
      }
      if (state !== 'OPEN') {
        ctx.save();
        ctx.fillStyle = 'rgba(255, 246, 227, 0.28)';
        ctx.fillRect(band.x, band.y, band.w, band.h);
        ctx.strokeStyle = C.cream;
        ctx.lineWidth = Math.max(1, 1.3 * m);
        ctx.setLineDash([2.4 * m, 1.6 * m]);
        ctx.strokeRect(band.x, band.y, band.w, band.h);
        ctx.restore();
        // The cost in a badge beside the span (above an east-west one, beside a north-south one).
        const r = 6.2 * m;
        const n: number = this.manifest.world.widthTiles;
        let bx = x + w / 2;
        let by = y + hh / 2;
        if (box.horizontal) by = box.y < 2 ? y + hh + r * 0.9 : y - r * 0.9;
        else bx = box.x + box.w > n - 2 ? x - r * 0.9 : x + w + r * 0.9;
        bx = clamp(bx, r + 1, this.px - r - 1);
        by = clamp(by, r + 1, this.px - r - 1);
        ctx.fillStyle = C.cream;
        ctx.strokeStyle = C.ink;
        ctx.lineWidth = Math.max(1, 1.2 * m);
        ctx.beginPath();
        ctx.arc(bx, by, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = C.ink;
        ctx.font = `800 ${Math.round(r * 1.35)}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(box.spec.cost), bx, by + r * 0.08);
      }
    }

    // The bank ring, then the logs, then the lodge on top.
    const lodge = this.manifest.lodge;
    const lx = lodge.positionX * u;
    const ly = lodge.positionY * u;
    const ring = Math.max(lodge.bankRadius * u, 7.5 * m);
    ctx.fillStyle = 'rgba(255, 246, 227, 0.22)';
    ctx.beginPath();
    ctx.arc(lx, ly, ring, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = C.cream;
    ctx.lineWidth = Math.max(1, 1.3 * m);
    ctx.setLineDash([2.2 * m, 1.8 * m]);
    ctx.stroke();
    ctx.setLineDash([]);

    for (const log of this.logs) {
      const len = 7 * m;
      const thick = 3.2 * m;
      const seed = log.id ? log.id.charCodeAt(log.id.length - 1) * 37 : Math.round(log.x / 97 + log.y / 61);
      const angle = (((seed % 60) - 30) * Math.PI) / 180;
      ctx.save();
      ctx.translate(log.x * u, log.y * u);
      ctx.rotate(angle);
      roundRect(ctx, -len / 2, -thick / 2, len, thick, thick / 2);
      ctx.fillStyle = C.log;
      ctx.fill();
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = Math.max(1, 0.9 * m);
      ctx.stroke();
      ctx.fillStyle = C.logEnd;
      ctx.beginPath();
      ctx.ellipse(len / 2 - thick * 0.42, 0, thick * 0.26, thick * 0.34, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // The lodge: a little house (roof, walls, door) so home reads without colour.
    const s = 5.6 * m;
    ctx.save();
    ctx.translate(lx, ly - s * 0.2);
    ctx.beginPath();
    ctx.moveTo(-s * 1.15, -s * 0.15);
    ctx.lineTo(0, -s * 1.2);
    ctx.lineTo(s * 1.15, -s * 0.15);
    ctx.lineTo(s * 0.82, -s * 0.15);
    ctx.lineTo(s * 0.82, s * 0.85);
    ctx.lineTo(-s * 0.82, s * 0.85);
    ctx.lineTo(-s * 0.82, -s * 0.15);
    ctx.closePath();
    ctx.fillStyle = C.woodDark;
    ctx.fill();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = C.cream;
    ctx.lineWidth = Math.max(1, 1.4 * m);
    ctx.stroke();
    ctx.fillStyle = C.self;
    ctx.fillRect(-s * 0.24, s * 0.2, s * 0.48, s * 0.65);
    ctx.restore();
  }

  private paintDynamic(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx || !this.markers) return;
    const { u, m } = this.scales();
    const C = MINI_COLORS;
    ctx.clearRect(0, 0, this.px, this.px);
    ctx.drawImage(this.markers, 0, 0);

    // What the camera shows: a light frame with a dark edge so it reads on grass and water.
    if (this.view) {
      const x = clamp(this.view.x * u, 0, this.px);
      const y = clamp(this.view.y * u, 0, this.px);
      const r = clamp((this.view.x + this.view.width) * u, 0, this.px);
      const b = clamp((this.view.y + this.view.height) * u, 0, this.px);
      const inset = 0.9 * m;
      for (const [width, color] of [
        [3.2 * m, 'rgba(43, 26, 14, 0.75)'],
        [1.5 * m, C.view],
      ] as const) {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        roundRect(ctx, x + inset, y + inset, Math.max(0, r - x - inset * 2), Math.max(0, b - y - inset * 2), 2 * m);
        ctx.stroke();
      }
    }

    // Beavers: others first, the player's own last and largest.
    const order = [...this.beavers].sort((a, b) => Number(!!a.self) - Number(!!b.self));
    const labels = this.size >= 150 && this.beavers.length > 1;
    for (const beaver of order) {
      const r = (beaver.self ? 4.6 : 3.8) * m;
      const a = (beaver.facing / 256) * Math.PI * 2;
      if (beaver.slot !== undefined) {
        drawMarker(ctx, beaver.slot, beaver.x * u, beaver.y * u, r * 1.15, { me: beaver.self === true });
        continue;
      }
      ctx.save();
      ctx.translate(beaver.x * u, beaver.y * u);
      if (beaver.self) {
        // A light halo so the player's own marker stands out from logs and the lodge.
        ctx.beginPath();
        ctx.arc(0, 0, r + 2.4 * m, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 246, 227, 0.55)';
        ctx.fill();
      }
      // A teardrop: round body, pointed nose the way it faces.
      const spread = 0.95;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r * 2.1, Math.sin(a) * r * 2.1);
      ctx.arc(0, 0, r, a + spread, a - spread + Math.PI * 2);
      ctx.closePath();
      ctx.fillStyle = beaver.color ?? C.self;
      ctx.fill();
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(1, (beaver.self ? 1.7 : 1.2) * m);
      ctx.strokeStyle = C.ink;
      ctx.stroke();
      if (labels && beaver.label) {
        ctx.fillStyle = C.ink;
        ctx.font = `800 ${Math.round(r * 1.3)}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(beaver.label, 0, r * 0.08);
      } else {
        ctx.beginPath();
        ctx.arc(Math.cos(a) * r * 0.25, Math.sin(a) * r * 0.25, r * 0.32, 0, Math.PI * 2);
        ctx.fillStyle = C.ink;
        ctx.fill();
      }
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- words

  private summary(): MiniMapSummary {
    const self = this.beavers.find((b) => b.self) ?? this.beavers[0] ?? null;
    const lodge = this.manifest.lodge;
    let home: string | null = null;
    if (self) {
      const dx = lodge.positionX - self.x;
      const dy = lodge.positionY - self.y;
      home = dx * dx + dy * dy <= lodge.bankRadius * lodge.bankRadius ? 'here' : compassWord(dx, dy);
    }
    const closedBridges = this.boxes.filter((b) => (this.bridges[b.spec.id] ?? 'CLOSED') === 'CLOSED').map((b) => b.spec.cost);
    return { logs: this.logs.length, home, closedBridges, beavers: this.beavers.length };
  }

  private updateLabel(): void {
    const summary = this.summary();
    const text = this.options.describe?.(summary) ?? describeMiniMap(summary);
    if (text === this.label) return;
    this.label = text;
    this.el.setAttribute('aria-label', text);
  }
}
