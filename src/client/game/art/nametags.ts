import { canvas, P } from './core.ts';
import { drawShape, slotLook } from './rivals.ts';

/**
 * Name tags over live beavers (D-037): the slot's marker shape in its
 * colour, then the display name, on a dark pill with a light edge so it
 * reads over grass, water and forest. Painted in CSS pixels at a device
 * pixel ratio: the scene keeps a tag at its CSS size whatever the camera
 * zoom (scale 1 / (zoom * dpr) in world space). My own tag says "You" on
 * a light pill. A deleted player's seat (D-028) keeps its slot look but
 * reads "Deleted player" in italics on a muted pill.
 */

/** The server's name for a deleted player's seat (LIVE_TOMBSTONE_NAME in src/server/storage/live.ts). */
export const DELETED_PLAYER_NAME = 'Deleted player';

/** Names longer than this many characters keep the first NAME_MAX_CHARS - 1 and an ellipsis (compact tags: 8). */
export const NAME_MAX_CHARS = 12;
export const COMPACT_MAX_CHARS = 8;

/** Where a tag's anchor goes: this many world px above the beaver's ground point (just over the tallest hat). */
export const TAG_LIFT = 80;

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/** Sizes (CSS px) of the two tag sizes: regular, and compact for a crowded field. */
export const TAG_SIZES = {
  regular: { height: 18, pointer: 4, font: `700 11px ${FONT}`, italic: `italic 600 11px ${FONT}`, maxText: 86, glyph: 9, maxChars: NAME_MAX_CHARS },
  compact: { height: 15, pointer: 3, font: `700 10px ${FONT}`, italic: `italic 600 10px ${FONT}`, maxText: 58, glyph: 7, maxChars: COMPACT_MAX_CHARS },
} as const;

export type TagSize = keyof typeof TAG_SIZES;

export const TAG_STYLE = {
  fill: 'rgba(43, 26, 14, 0.9)',
  edge: '#fff6e3',
  text: '#fff6e3',
  meFill: '#fff6e3',
  meEdge: P.ink,
  meText: P.ink,
  deletedFill: 'rgba(78, 68, 60, 0.9)',
  deletedText: '#efe6d6',
} as const;

export type TagKind = 'player' | 'me' | 'deleted';

/** Control, zero-width and direction-override characters: never shown in a tag. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const INVISIBLE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]', 'g');

/** The words on a tag: "You" for me, the tombstone for a deleted seat, a neutral name for a missing one, shortened past 12 characters. */
export const nameTagText = (displayName: string | null | undefined, slot: number, options: { me?: boolean; size?: TagSize } = {}): { text: string; kind: TagKind } => {
  const max = TAG_SIZES[options.size ?? 'regular'].maxChars;
  if (options.me) return { text: 'You', kind: 'me' };
  const clean = (displayName ?? '').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  if (clean === DELETED_PLAYER_NAME) return { text: DELETED_PLAYER_NAME, kind: 'deleted' };
  // A missing name never shows a raw identity (ACCEPTANCE L07).
  if (clean === '') return { text: `Beaver ${slotLook(slot).slot + 1}`, kind: 'player' };
  const chars = [...clean];
  return { text: chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : clean, kind: 'player' };
};

export type NameTag = {
  canvas: HTMLCanvasElement;
  /** CSS size, and the anchor (bottom centre of the pointer) to place just above the beaver's head. */
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
  text: string;
  kind: TagKind;
};

const cache = new Map<string, NameTag>();

export const paintNameTag = (displayName: string | null | undefined, slot: number, options: { me?: boolean; dpr?: number; size?: TagSize } = {}): NameTag => {
  const { text: wanted, kind } = nameTagText(displayName, slot, options);
  const dpr = Math.max(1, Math.min(4, options.dpr ?? 1));
  const size = options.size ?? 'regular';
  const key = `${slot}|${kind}|${wanted}|${dpr}|${size}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const start = performance.now();
  const look = slotLook(slot);
  const S = { ...TAG_STYLE, ...TAG_SIZES[size] };
  const font = kind === 'deleted' ? S.italic : S.font;
  // Measure, then shorten by pixels too (wide letters) until it fits.
  const [, pctx] = canvas(1, 1);
  pctx.font = font;
  let text = wanted;
  while (pctx.measureText(text).width > S.maxText && [...text].length > 2) text = `${[...text].slice(0, -2).join('')}…`;
  const glyph = S.glyph;
  const padL = size === 'compact' ? 4 : 5;
  const gap = size === 'compact' ? 3 : 4;
  const padR = size === 'compact' ? 5 : 7;
  const textW = Math.ceil(pctx.measureText(text).width);
  const width = padL + glyph + gap + textW + padR;
  const height = S.height + S.pointer;
  const [c, ctx] = canvas(Math.ceil(width * dpr) + 2, Math.ceil(height * dpr) + 2);
  ctx.scale(dpr, dpr);
  ctx.translate(1 / dpr, 1 / dpr);
  const pill = (): void => {
    const r = S.height / 2;
    const w = width - 2;
    const h = S.height - 2;
    ctx.beginPath();
    ctx.moveTo(1 + r, 1);
    ctx.lineTo(1 + w - r, 1);
    ctx.arc(1 + w - r, 1 + r - 1, r - 1, -Math.PI / 2, Math.PI / 2);
    // The pointer, centred under the pill.
    ctx.lineTo(width / 2 + S.pointer, 1 + h);
    ctx.lineTo(width / 2, 1 + h + S.pointer);
    ctx.lineTo(width / 2 - S.pointer, 1 + h);
    ctx.lineTo(1 + r, 1 + h);
    ctx.arc(1 + r, 1 + r - 1, r - 1, Math.PI / 2, (Math.PI * 3) / 2);
    ctx.closePath();
  };
  ctx.lineJoin = 'round';
  pill();
  ctx.fillStyle = kind === 'me' ? S.meFill : kind === 'deleted' ? S.deletedFill : S.fill;
  ctx.fill();
  if (kind === 'me') {
    // My tag: a light pill ringed in my colour, with a dark outer edge so it reads on pale grass.
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = S.meEdge;
    ctx.stroke();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = look.color;
    ctx.stroke();
  } else {
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = S.edge;
    ctx.globalAlpha = kind === 'deleted' ? 0.6 : 0.92;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  // The slot's shape, in its colour (hollow for a deleted seat).
  const gx = padL + glyph / 2;
  const gy = S.height / 2;
  drawShape(ctx, look.marker, gx, gy, glyph / 2);
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = kind === 'me' ? P.ink : 'rgba(255, 250, 235, 0.9)';
  ctx.stroke();
  if (kind !== 'deleted') {
    ctx.fillStyle = look.color;
    ctx.fill();
  }
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = kind === 'me' ? S.meText : kind === 'deleted' ? S.deletedText : S.text;
  ctx.fillText(text, padL + glyph + gap, S.height / 2 + 0.5);
  const tag: NameTag = { canvas: c, width: c.width / dpr, height: c.height / dpr, anchorX: c.width / dpr / 2, anchorY: S.height - 1 + S.pointer + 1 / dpr, text, kind };
  cache.set(key, tag);
  performance.measure?.('bb-name-tag', { start, detail: { slot: look.slot, kind } });
  return tag;
};

export type TagBox = { x: number; y: number; width: number; height: number; me?: boolean };

/**
 * Lifts overlapping tags apart, in CSS px: each box is a tag at its anchor
 * (x, y = the pointer tip, so the box spans y - height .. y). My tag keeps
 * its place first, then lower tags (nearer the viewer) before higher ones;
 * a tag that still overlaps is lifted just clear of what it hits, at most
 * `maxLift`. Returns each tag's upward lift, and whether it had to stop
 * short (`crowded`: the scene can switch that tag to the compact size or
 * hide its text).
 */
export const stackTags = (boxes: readonly TagBox[], options: { gap?: number; maxLift?: number } = {}): { lift: number; crowded: boolean }[] => {
  const gap = options.gap ?? 2;
  const maxLift = options.maxLift ?? 40;
  const order = boxes.map((b, i) => ({ b, i })).sort((p, q) => Number(q.b.me ?? false) - Number(p.b.me ?? false) || q.b.y - p.b.y || p.i - q.i);
  const placed: { left: number; right: number; top: number; bottom: number }[] = [];
  const out = boxes.map(() => ({ lift: 0, crowded: false }));
  for (const { b, i } of order) {
    let lift = 0;
    for (let guard = 0; guard < boxes.length + 1; guard += 1) {
      const top = b.y - b.height - lift;
      const bottom = b.y - lift;
      const hit = placed.find((p) => b.x - b.width / 2 < p.right + gap && b.x + b.width / 2 > p.left - gap && top < p.bottom + gap && bottom > p.top - gap);
      if (!hit) break;
      lift = b.y - (hit.top - gap);
    }
    const crowded = lift > maxLift;
    const used = Math.min(lift, maxLift);
    out[i] = { lift: used, crowded };
    placed.push({ left: b.x - b.width / 2, right: b.x + b.width / 2, top: b.y - b.height - used, bottom: b.y - used });
  }
  return out;
};

/** Forgets painted tags (names change between matches). */
export const releaseNameTags = (): void => {
  cache.clear();
};
