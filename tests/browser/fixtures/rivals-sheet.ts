/**
 * A preview sheet for the live-match art (bundled and opened by
 * tests/browser/client-art-rivals.test.ts): all eight slots on grass and
 * along the river at phone scale, with name tags and my ring, a closer look
 * at the hats, the bonk, scatter and TAKEN effects in full and reduced
 * motion, name tag cases and mini-map markers. It reports what it painted
 * on `globalThis.__sheet` for the test to check.
 */
import { BEAVER, beaverFrame, type Atlas } from '../../../src/client/game/art/beaver.ts';
import { bonkFrame, paintBonkPuff, paintBonkStar, paintTakenBadge, scatterArc, scatterFrame, takenBadgeFrame, TAKEN_BADGE } from '../../../src/client/game/art/bumps.ts';
import { TILE_PX, WORLD_PX } from '../../../src/client/game/art/core.ts';
import { paintLog, paintShadow, LOG } from '../../../src/client/game/art/pieces.ts';
import { paintNameTag, DELETED_PLAYER_NAME, stackTags, TAG_LIFT, type NameTag } from '../../../src/client/game/art/nametags.ts';
import { sceneArt } from '../../../src/client/game/art/prepaint.ts';
import { drawMarker, LIVE_SLOTS, ME_RING, paintMeRing, paintRivalAtlas } from '../../../src/client/game/art/rivals.ts';
import { TRAINING_RIVER } from '../../../src/client/game/trainingRiver.ts';

type Sheet = {
  ready: boolean;
  atlases: { slot: number; w: number; h: number; frames: number; sameFrames: boolean }[];
  base: { w: number; h: number; frames: number };
  /** Pixels that differ from the plain beaver in the idle south-east frame, per slot. */
  hatPixels: number[];
  /** Pixels that differ between each pair of slots in that frame (the smallest pair). */
  minPairPixels: number;
  tags: { slot: number; text: string; kind: string; width: number }[];
  measures: Record<string, number[]>;
};

const sheet: Sheet = { ready: false, atlases: [], base: { w: 0, h: 0, frames: 0 }, hatPixels: [], minPairPixels: 0, tags: [], measures: {} };
(globalThis as unknown as { __sheet: Sheet }).__sheet = sheet;

const dpr = window.devicePixelRatio || 1;
/** A phone field shows the 24-tile world in about 366 CSS px. */
const PHONE = 366 / WORLD_PX;
const BEAVER_SCALE = 1.7;
const BADGE_SCALE = 1.15;

const art = sceneArt(TRAINING_RIVER);
const atlases: Atlas[] = Array.from({ length: LIVE_SLOTS }, (_, slot) => paintRivalAtlas(slot, art.beaver));
const rings = Array.from({ length: LIVE_SLOTS }, (_, slot) => paintMeRing(slot));
const shadow = paintShadow();
const log = paintLog();

const panel = (title: string, cssW: number, cssH: number): CanvasRenderingContext2D => {
  const h2 = document.createElement('h2');
  h2.textContent = title;
  document.body.append(h2);
  const c = document.createElement('canvas');
  c.width = Math.round(cssW * dpr);
  c.height = Math.round(cssH * dpr);
  c.style.width = `${cssW}px`;
  c.style.height = `${cssH}px`;
  document.body.append(c);
  return c.getContext('2d') as CanvasRenderingContext2D;
};

/** World drawing at `k` CSS px per world px, with the view's top-left at world (x0, y0). */
const world = (ctx: CanvasRenderingContext2D, k: number, x0: number, y0: number): void => {
  ctx.setTransform(dpr * k, 0, 0, dpr * k, -x0 * dpr * k, -y0 * dpr * k);
};
const css = (ctx: CanvasRenderingContext2D): void => {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
};

const drawBeaver = (ctx: CanvasRenderingContext2D, atlas: Atlas, x: number, y: number, view: number, pose: number, alpha = 1): void => {
  const f = atlas.frames.find((fr) => fr.name === beaverFrame(view, pose))!;
  ctx.globalAlpha = 0.95 * alpha;
  ctx.drawImage(shadow, x - 32, y - 16, 64, 32);
  ctx.globalAlpha = alpha;
  const s = BEAVER_SCALE / BEAVER.res;
  ctx.drawImage(atlas.canvas, f.x, f.y, f.w, f.h, x - BEAVER.ox * BEAVER_SCALE, y - BEAVER.oy * BEAVER_SCALE, f.w * s, f.h * s);
  ctx.globalAlpha = 1;
};

const drawTag = (ctx: CanvasRenderingContext2D, tag: NameTag, sx: number, sy: number): void => {
  css(ctx);
  ctx.drawImage(tag.canvas, sx - tag.anchorX, sy - tag.anchorY, tag.width, tag.height);
};

const NAMES = ['beaverqueen', 'u_rapids', 'Logjam_Larry', 'mossy', 'TheVeryLongestNameHere', DELETED_PLAYER_NAME, 'dam_good', ''];

/** A band of the training river at a scale, with the eight beavers placed at world points and tagged. */
const band = (title: string, k: number, rows: [number, number], spots: [number, number][], views: number[], tags: boolean): void => {
  const x0 = 0;
  const y0 = rows[0] * TILE_PX;
  const wWorld = WORLD_PX;
  const hWorld = (rows[1] - rows[0]) * TILE_PX;
  const ctx = panel(title, Math.round(wWorld * k), Math.round(hWorld * k));
  world(ctx, k, x0, y0);
  ctx.drawImage(art.terrain, 0, 0);
  const order = spots.map((p, slot) => ({ p, slot })).sort((a, b) => a.p[1] - b.p[1]);
  for (const { p, slot } of order) {
    const [tx, ty] = p;
    const x = tx * TILE_PX;
    const y = ty * TILE_PX;
    world(ctx, k, x0, y0);
    if (slot === 0) ctx.drawImage(rings[0]!, x - ME_RING.ox, y - ME_RING.oy, ME_RING.w, ME_RING.h);
    drawBeaver(ctx, atlases[slot]!, x, y, views[slot]!, 4);
  }
  if (!tags) return;
  // Tags at TAG_LIFT over each beaver, lifted apart where they overlap; a tag that cannot clear goes compact.
  const placed = spots.map((p, slot) => ({ slot, tag: paintNameTag(NAMES[slot], slot, { me: slot === 0, dpr }), sx: (p[0] * TILE_PX - x0) * k, sy: (p[1] * TILE_PX - y0 - TAG_LIFT) * k }));
  const lifts = stackTags(placed.map((t) => ({ x: t.sx, y: t.sy, width: t.tag.width, height: t.tag.height, me: t.slot === 0 })), { maxLift: 30 });
  placed.forEach((t, i) => {
    const tag = lifts[i]!.crowded ? paintNameTag(NAMES[t.slot], t.slot, { me: t.slot === 0, dpr, size: 'compact' }) : t.tag;
    drawTag(ctx, tag, t.sx, t.sy - lifts[i]!.lift);
  });
};

// Eight beavers on the grass either side of the river, then lined along both banks.
band(
  'On grass, phone scale (my beaver: the ring and "You")',
  PHONE,
  [2, 9],
  [
    [3, 5.5],
    [5.5, 4.5],
    [8, 6],
    [2.5, 8],
    [14.5, 4.5],
    [17, 6.5],
    [19.5, 4.5],
    [21, 7.5],
  ],
  [1, 2, 3, 0, 5, 6, 7, 4],
  true
);
band(
  'Near water, phone scale (tags lifted apart by stackTags)',
  PHONE,
  [8, 17],
  [
    [10.4, 10.5],
    [10.4, 12.5],
    [10.4, 14.5],
    [10.4, 16.2],
    [13.6, 10.8],
    [13.6, 12.8],
    [13.6, 14.8],
    [13.6, 16.4],
  ],
  [2, 2, 1, 3, 6, 6, 5, 7],
  true
);
band(
  'The hats up close (2.5x phone scale, no tags)',
  PHONE * 2.5,
  [3, 6.5],
  [
    [1.6, 5.6],
    [4.3, 5.6],
    [7, 5.6],
    [9.7, 5.6],
    [14.3, 5.6],
    [17, 5.6],
    [19.7, 5.6],
    [22.4, 5.6],
  ],
  [1, 1, 1, 1, 1, 1, 1, 1],
  false
);

// Every facing for two slots, to check the hats sit right all the way round.
{
  const k = PHONE * 2.5;
  const step = 118;
  const ctx = panel('Facings 0-7 of every slot: idle, then a walk, a raised and a striking build frame', Math.round(8 * step * k), Math.round(8 * 100 * k));
  world(ctx, k, 0, 0);
  ctx.fillStyle = '#7fae5a';
  ctx.fillRect(0, 0, 8 * step, 8 * 100);
  for (let slot = 0; slot < LIVE_SLOTS; slot += 1) {
    for (let view = 0; view < 8; view += 1) drawBeaver(ctx, atlases[slot]!, view * step + step / 2, slot * 100 + 78, view, [4, 1, 5, 6][(view + slot) % 4]!);
  }
}

// Effects at phone scale: full motion on the left, reduced on the right.
{
  const k = PHONE * 1.6;
  const wWorld = 12 * TILE_PX;
  const hWorld = 4.5 * TILE_PX;
  const ctx = panel('Bonk, scatter and TAKEN (1.6x phone scale): full motion | reduced motion', Math.round(wWorld * k), Math.round(hWorld * k));
  world(ctx, k, 0, 0);
  ctx.fillStyle = '#6f9f4e';
  ctx.fillRect(0, 0, wWorld, hWorld);
  ctx.drawImage(art.terrain, -TILE_PX * 13, -TILE_PX * 3);
  const star = paintBonkStar();
  const puff = paintBonkPuff();
  for (const [side, reduced] of [
    [0, false],
    [1, true],
  ] as const) {
    const ox = side * 6 * TILE_PX;
    const a = { x: ox + 1.6 * TILE_PX, y: 1.6 * TILE_PX };
    const b = { x: ox + 2.6 * TILE_PX, y: 1.7 * TILE_PX };
    const contact = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const f = bonkFrame(140, reduced, { x: b.x - a.x, y: b.y - a.y });
    drawBeaver(ctx, atlases[2]!, a.x - f.recoil, a.y, 2, 4);
    drawBeaver(ctx, atlases[5]!, b.x + f.recoil, b.y, 6, 4);
    for (const p of f.puffs) {
      ctx.globalAlpha = p.alpha;
      const s = 30 * p.scale;
      ctx.drawImage(puff, contact.x + p.dx - s / 2, contact.y + p.dy - s / 2 + 8, s, s);
    }
    ctx.globalAlpha = f.star.alpha;
    ctx.save();
    ctx.translate(contact.x, contact.y - 30);
    ctx.rotate(f.star.rotation);
    const s = 56 * f.star.scale * 0.8;
    ctx.drawImage(star, -s / 2, -s / 2, s, s);
    ctx.restore();
    ctx.globalAlpha = 1;
    // Three logs scattered from beaver b's train to landing tiles 1.5 tiles out.
    const from = { x: b.x - 30, y: b.y + 4 };
    const landings = [
      { x: contact.x + 1.5 * TILE_PX, y: contact.y + 0.4 * TILE_PX },
      { x: contact.x + 0.3 * TILE_PX, y: contact.y + 1.6 * TILE_PX },
      { x: contact.x - 1.2 * TILE_PX, y: contact.y + 1.3 * TILE_PX },
    ];
    for (const to of landings) {
      const arc = scatterArc(from, to);
      if (!reduced) {
        ctx.setLineDash([5, 6]);
        ctx.strokeStyle = 'rgba(255, 246, 227, 0.8)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        arc.path(16).forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.stroke();
        ctx.setLineDash([]);
      }
      const at = scatterFrame(arc, 4.5, reduced);
      ctx.globalAlpha = 0.5;
      ctx.drawImage(shadow, at.x - 20 * at.shadow, at.y - 10 * at.shadow, 40 * at.shadow, 20 * at.shadow);
      ctx.globalAlpha = at.alpha;
      ctx.save();
      ctx.translate(at.x, at.y - at.lift);
      ctx.rotate(at.angle);
      const lw = log.width / LOG.res;
      const lh = log.height / LOG.res;
      ctx.drawImage(log, -lw * 0.65, -lh * 0.65, lw * 1.3, lh * 1.3);
      ctx.restore();
      ctx.globalAlpha = 1;
    }
    // A bridge someone else (slot 6) is building.
    const t = takenBadgeFrame(reduced ? 0 : 230, reduced);
    const badge = paintTakenBadge(6, t.frame);
    const bx = ox + 4.6 * TILE_PX;
    const by = 1.2 * TILE_PX - t.bob;
    ctx.drawImage(badge, bx - TAKEN_BADGE.x * BADGE_SCALE, by - TAKEN_BADGE.y * BADGE_SCALE, TAKEN_BADGE.w * BADGE_SCALE, TAKEN_BADGE.h * BADGE_SCALE);
    const other = paintTakenBadge(6, 1);
    ctx.drawImage(other, bx - TAKEN_BADGE.x * BADGE_SCALE, by + 1.4 * TILE_PX - TAKEN_BADGE.y * BADGE_SCALE, TAKEN_BADGE.w * BADGE_SCALE, TAKEN_BADGE.h * BADGE_SCALE);
  }
}

// Name tag cases on grass, sand and water, at their CSS size.
{
  const ctx = panel('Name tags: long name, deleted, missing, me, short (last row compact)', 366, 165);
  css(ctx);
  const grounds = ['#7fae5a', '#c4dd86', '#3c93b9', '#235f88', '#2f5a37'];
  grounds.forEach((g, i) => {
    ctx.fillStyle = g;
    ctx.fillRect(0, i * 33, 366, 33);
  });
  const cases: [string, number, boolean][] = [
    ['TheVeryLongestNameHere', 4, false],
    [DELETED_PLAYER_NAME, 5, false],
    ['', 7, false],
    ['beaverqueen', 0, true],
    ['mossy', 3, false],
  ];
  grounds.forEach((_, row) => {
    let x = 6;
    for (const [name, slot, me] of cases) {
      const tag = paintNameTag(name, slot, { me, dpr, size: row === 4 ? 'compact' : 'regular' });
      if (row === 0) sheet.tags.push({ slot, text: tag.text, kind: tag.kind, width: tag.width });
      ctx.drawImage(tag.canvas, x, row * 33 + 6, tag.width, tag.height);
      x += tag.width + 6;
    }
  });
}

// Mini-map markers at mini-map size on grass, water and forest.
{
  const ctx = panel('Mini-map markers (radius 4 and 6 CSS px; me ringed, deleted hollow)', 366, 120);
  css(ctx);
  const grounds = ['#7fae5a', '#3c93b9', '#2f5a37'];
  grounds.forEach((g, i) => {
    ctx.fillStyle = g;
    ctx.fillRect(0, i * 40, 366, 40);
    for (let slot = 0; slot < LIVE_SLOTS; slot += 1) {
      drawMarker(ctx, slot, 16 + slot * 22, i * 40 + 13, 4, { me: slot === 0 && i === 0 });
      drawMarker(ctx, slot, 200 + slot * 20, i * 40 + 20, slot === 5 ? 4 : 6, { deleted: slot === 5 });
    }
  });
}

// What the test checks: same layout as the solo atlas, hats that differ from it and from each other.
const sample = (atlas: Atlas): Uint8ClampedArray => {
  const f = atlas.frames.find((fr) => fr.name === beaverFrame(1, 4))!;
  const c = document.createElement('canvas');
  c.width = f.w;
  c.height = f.h;
  const ctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  ctx.drawImage(atlas.canvas, f.x, f.y, f.w, f.h, 0, 0, f.w, f.h);
  return ctx.getImageData(0, 0, f.w, f.h).data;
};
const differ = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) + Math.abs(a[i + 3]! - b[i + 3]!) > 48) n += 1;
  return n;
};
const base = sample(art.beaver);
const samples = atlases.map(sample);
sheet.base = { w: art.beaver.canvas.width, h: art.beaver.canvas.height, frames: art.beaver.frames.length };
sheet.atlases = atlases.map((a, slot) => ({
  slot,
  w: a.canvas.width,
  h: a.canvas.height,
  frames: a.frames.length,
  sameFrames: a.frames.every((f, i) => {
    const g = art.beaver.frames[i]!;
    return f.name === g.name && f.x === g.x && f.y === g.y && f.w === g.w && f.h === g.h;
  }),
}));
sheet.hatPixels = samples.map((s) => differ(s, base));
let min = Infinity;
for (let i = 0; i < samples.length; i += 1) for (let j = i + 1; j < samples.length; j += 1) min = Math.min(min, differ(samples[i]!, samples[j]!));
sheet.minPairPixels = min;
for (const e of performance.getEntriesByType('measure')) {
  if (!e.name.startsWith('bb-')) continue;
  (sheet.measures[e.name] ??= []).push(Math.round(e.duration * 10) / 10);
}
sheet.ready = true;
