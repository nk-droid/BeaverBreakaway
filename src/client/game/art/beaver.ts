import { addEllipse, canvas, ellipse, linear, P, shadedEllipse, withEllipseClip, type Tones } from './core.ts';
import { facingCamera, LIGHT, projectEllipsoid, projectPoint, viewAngle, VIEWS, walkPose, type ScreenEllipse, type Vec3 } from './geometry.ts';

/**
 * The beaver as a small 3D character: ellipsoid body parts in its own
 * frame (forward, side, up), projected by the tilted camera for each of
 * the eight facings and painted far-to-near with light from the upper
 * left. Every facing is painted rather than mirrored, so the light never
 * flips. Poses: four walk frames (diagonal gait, a bob and a squash on
 * contact), an idle stance and two hammering frames for construction.
 */

export const BEAVER = {
  /** Texture pixels per design unit (design units are world pixels at scale 1). */
  res: 2,
  /** Frame size in design units, and where the ground point under the body sits. */
  w: 80,
  h: 74,
  ox: 40,
  oy: 44,
} as const;

export const BEAVER_POSE = { walk: [0, 1, 2, 3], idle: 4, build: [5, 6] } as const;
export const BEAVER_POSES = 7;

export const beaverFrame = (view: number, pose: number): string => `b${view}-${pose}`;

/** Local point (forward, side, up) of the tail tip, where the log train's rope ties on. */
export const BEAVER_TAIL: Vec3 = [-34, 0, 3];

const FUR: Tones = { light: '#b87a48', base: '#774526', dark: '#3a1f0e' };
const FUR_HEAD: Tones = { light: '#c98d56', base: '#83502c', dark: '#442612' };
const MUZZLE: Tones = { light: '#f6dcb0', base: '#d6a674', dark: '#93653d' };
const PAW: Tones = { light: '#7a5236', base: '#4a2d18', dark: '#22130a' };
const EAR: Tones = { light: '#8b5c38', base: '#5e3a1f', dark: '#2e1b0d' };
const TAIL: Tones = { light: '#7c6658', base: '#4a3a32', dark: '#211713' };
const TAIL_UNDER: Tones = { light: '#3d2f29', base: '#2a1f1a', dark: '#140d0a' };
const NOSE: Tones = { light: '#6a4a3a', base: '#2b1a0e', dark: '#120a05' };
const MALLET: Tones = { light: '#ffe0a8', base: '#d9a062', dark: '#8a5428' };

const OUTLINE = 1.35;

type Part = {
  c: Vec3;
  r: Vec3;
  tones: Tones;
  pitch?: number;
  /** Silhouette outline (default true). */
  outline?: boolean;
  /** A faint inner edge after filling, to separate overlapping forms. */
  inner?: boolean;
  /** Only drawn when this local direction faces the camera more than `min`. */
  normal?: Vec3;
  min?: number;
  depthBias?: number;
  detail?: (ctx: CanvasRenderingContext2D, e: ScreenEllipse, heading: number, pitch: number) => void;
  /** Drawn instead of a shaded ellipse. */
  custom?: (ctx: CanvasRenderingContext2D, heading: number) => void;
  /** Screen point used for ordering custom parts. */
  at?: Vec3;
};

type Pose = {
  stride: number;
  lift: [number, number];
  bob: number;
  squash: number;
  sway: number;
  build: 0 | 1 | 2;
};

const poseOf = (index: number): Pose => {
  if (index < 4) {
    const w = walkPose(index);
    return { stride: w.stride, lift: w.lift, bob: w.bob, squash: w.squash, sway: -w.stride, build: 0 };
  }
  if (index === BEAVER_POSE.idle) return { stride: 0, lift: [0, 0], bob: 0.35, squash: 0.3, sway: 0, build: 0 };
  return { stride: 0, lift: [0, 0], bob: 0.2, squash: 0.2, sway: 0, build: index === 5 ? 1 : 2 };
};

const BELLY: Tones = { light: '#d6a06a', base: '#a87046', dark: '#6e4628' };
const BACK: Tones = { light: '#7a4a28', base: '#4e2b13', dark: '#2e1809' };

/**
 * Tone bands inside a body part: a lighter belly low down, a darker back
 * along the top, then short fur strokes (lit up and left, dark down and right).
 */
const bodyDetail =
  (seed: number, belly: { c: Vec3; r: Vec3 }, back: { c: Vec3; r: Vec3 } | null) =>
  (ctx: CanvasRenderingContext2D, e: ScreenEllipse, heading: number, pitch: number): void => {
    withEllipseClip(ctx, e.x, e.y, e.rx, e.ry, e.rotation, () => {
      const b = projectEllipsoid(belly.c, belly.r, heading, pitch);
      ctx.globalAlpha = 0.85;
      shadedEllipse(ctx, b.x, b.y, b.rx, b.ry, b.rotation, BELLY, 0.3);
      if (back) {
        const d = projectEllipsoid(back.c, back.r, heading, pitch);
        ctx.globalAlpha = 0.6;
        shadedEllipse(ctx, d.x, d.y, d.rx, d.ry, d.rotation, BACK, 0.5);
      }
      ctx.globalAlpha = 1;
      // A warm rim of light along the upper-left edge only.
      const reach = Math.max(e.rx, e.ry);
      ctx.strokeStyle = linear(ctx, e.x + LIGHT.x * reach, e.y + LIGHT.y * reach, e.x, e.y, [
        [0, 'rgba(255, 216, 150, 0.6)'],
        [0.55, 'rgba(255, 216, 150, 0)'],
      ]);
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(e.x, e.y, e.rx, e.ry, e.rotation, 0, Math.PI * 2);
      ctx.stroke();
      const lit = new Path2D();
      const dark = new Path2D();
      for (let i = 0; i < 6; i += 1) {
        const a = (i * 2.399 + seed) % (Math.PI * 2);
        const d = 0.25 + ((i * 0.37) % 0.6);
        const x = e.x + Math.cos(a) * e.rx * d * Math.cos(e.rotation) - Math.sin(a) * e.ry * d * Math.sin(e.rotation);
        const y = e.y + Math.cos(a) * e.rx * d * Math.sin(e.rotation) + Math.sin(a) * e.ry * d * Math.cos(e.rotation);
        const p = x - e.x + (y - e.y) < 0 ? lit : dark;
        p.moveTo(x - Math.cos(e.rotation) * 2.2, y - Math.sin(e.rotation) * 2.2 + 0.6);
        p.quadraticCurveTo(x, y - 0.8, x + Math.cos(e.rotation) * 2.2, y + Math.sin(e.rotation) * 2.2 + 0.6);
      }
      ctx.lineCap = 'round';
      ctx.lineWidth = 0.7;
      ctx.strokeStyle = 'rgba(236, 190, 130, 0.28)';
      ctx.stroke(lit);
      ctx.strokeStyle = 'rgba(40, 20, 8, 0.25)';
      ctx.stroke(dark);
    });
  };

/** The paddle tail's scaly crosshatch, with a lit edge toward the light. */
const tailDetail = (ctx: CanvasRenderingContext2D, e: ScreenEllipse): void => {
  withEllipseClip(ctx, e.x, e.y, e.rx * 0.94, e.ry * 0.9, e.rotation, () => {
    const span = Math.max(e.rx, e.ry) * 1.2;
    const hatch = new Path2D();
    for (const angle of [e.rotation + Math.PI / 4, e.rotation - Math.PI / 4]) {
      const cx = Math.cos(angle);
      const cy = Math.sin(angle);
      for (let k = -span; k <= span; k += 2.3) {
        hatch.moveTo(e.x - cx * span - cy * k, e.y - cy * span + cx * k);
        hatch.lineTo(e.x + cx * span - cy * k, e.y + cy * span + cx * k);
      }
    }
    ctx.lineWidth = 0.55;
    ctx.strokeStyle = 'rgba(18, 11, 8, 0.55)';
    ctx.stroke(hatch);
    // Scale highlights catch the light on the upper-left half.
    const glints = new Path2D();
    for (let i = -3; i <= 3; i += 1) {
      for (let j = -2; j <= 2; j += 1) {
        const x = e.x + i * 2.3 * Math.cos(e.rotation) - j * 2.3 * Math.sin(e.rotation);
        const y = e.y + i * 2.3 * Math.sin(e.rotation) + j * 2.3 * Math.cos(e.rotation);
        if (x - e.x + (y - e.y) * 1.4 < 0) glints.rect(x - 0.5, y - 0.5, 1, 0.8);
      }
    }
    ctx.fillStyle = 'rgba(190, 165, 145, 0.32)';
    ctx.fill(glints);
  });
};

const eyeDetail = (ctx: CanvasRenderingContext2D, e: ScreenEllipse): void => {
  ellipse(ctx, e.x - e.rx * 0.32, e.y - e.ry * 0.38, Math.max(0.45, e.rx * 0.36), Math.max(0.45, e.ry * 0.36), 'rgba(255, 250, 235, 0.95)');
};

const noseDetail = (ctx: CanvasRenderingContext2D, e: ScreenEllipse): void => {
  ellipse(ctx, e.x - e.rx * 0.35, e.y - e.ry * 0.4, e.rx * 0.32, e.ry * 0.25, 'rgba(255, 255, 255, 0.45)');
};

const parts = (pose: Pose): Part[] => {
  const { stride, lift, bob, squash, sway, build } = pose;
  const up = bob * 0.9;
  const list: Part[] = [];
  // Sitting up on the haunches to swing the mallet (1), leaning into the strike (2).
  const rear = build === 1 ? 0.42 : build === 2 ? 0.12 : 0;
  // Tail: a dark underside peeking below a hatched top, swinging against the stride.
  const tailC: Vec3 = [-25.5, sway * 2.6, build ? 2.2 : 3];
  const tailPitch = build ? 0 : -0.12;
  list.push({ c: [tailC[0], tailC[1], tailC[2] - 1.3], r: [12.4, 8.6, 1.7], pitch: tailPitch, tones: TAIL_UNDER });
  list.push({ c: tailC, r: [12, 8.2, 1.6], pitch: tailPitch, tones: TAIL, inner: true, detail: tailDetail, depthBias: 0.2 });
  list.push({ c: [-17, sway * 0.8, 5.2], r: [5.5, 6.2, 3.8], tones: FUR });
  // Hind paws (webbed, larger) and front paws on a diagonal gait.
  const hindZ = (k: 0 | 1): number => 1.6 + lift[k] * 2.4;
  list.push({ c: [-9 - 4.5 * stride, -9.8, hindZ(0)], r: [5.2, 3.8, 2.4], tones: PAW, inner: true });
  list.push({ c: [-9 + 4.5 * stride, 9.8, hindZ(1)], r: [5.2, 3.8, 2.4], tones: PAW, inner: true });
  // Body: a pear of rump and chest; contact frames squash, passing frames stretch up.
  const sq = squash;
  const lean = rear * 9;
  list.push({
    c: [-5, 0, 10.4 + up],
    r: [15.5 + sq * 0.7, 12.4 + sq * 0.6, 10 - sq * 0.7],
    pitch: rear * 0.6,
    tones: FUR,
    detail: bodyDetail(1.3, { c: [-4, 0, 2.5 + up], r: [14, 10.5, 5.5] }, { c: [-6, 0, 18 + up], r: [12.5, 8, 4.4] }),
  });
  list.push({
    c: [5.5 - lean * 0.3, 0, 11 + up + lean],
    r: [9, 10, 8.8 - sq * 0.4],
    pitch: rear,
    tones: FUR,
    detail: bodyDetail(2.1, { c: [8 - lean * 0.3, 0, 4.5 + up + lean], r: [7.5, 8, 5] }, null),
  });
  // Front paws.
  const frontZ = (k: 0 | 1): number => 1.5 + lift[k] * 2.6;
  if (build === 0) {
    list.push({ c: [9 + 4.5 * stride, -8, frontZ(1)], r: [3.8, 3.1, 2.3], tones: PAW, inner: true });
    list.push({ c: [9 - 4.5 * stride, 8, frontZ(0)], r: [3.8, 3.1, 2.3], tones: PAW, inner: true });
  }
  // Head with ears, muzzle, nose, eyes and teeth.
  const headZ = 13.8 + bob * 0.7 + (build === 1 ? 9 : build === 2 ? 1 : 0);
  const headF = 15 + (build === 1 ? -3 : build === 2 ? 2 : 0);
  const tilt = build === 2 ? 0.3 : build === 1 ? -0.15 : 0;
  list.push({ c: [headF, 0, headZ], r: [9, 8.8, 8.2], tones: FUR_HEAD, inner: true });
  list.push({ c: [headF - 3.5, -6.6, headZ + 6.6], r: [2.6, 2.4, 2.4], tones: EAR });
  list.push({ c: [headF - 3.5, 6.6, headZ + 6.6], r: [2.6, 2.4, 2.4], tones: EAR });
  list.push({ c: [headF + 7, 0, headZ - 2.6 - tilt * 6], r: [5.4, 6, 4.6], tones: MUZZLE, inner: true, depthBias: 0.5 });
  list.push({
    c: [headF + 11.6, 0, headZ - 1.4 - tilt * 8],
    r: [2, 2.7, 1.8],
    tones: NOSE,
    outline: false,
    normal: [1, 0, 0.2],
    min: -0.55,
    depthBias: 1,
    detail: noseDetail,
  });
  for (const side of [-1, 1] as const) {
    list.push({
      c: [headF + 4.4, side * 5, headZ + 2.6 - tilt * 3],
      r: [1.6, 1.7, 1.9],
      tones: { light: '#3a2516', base: '#1e120a', dark: '#0c0704' },
      outline: false,
      normal: [0.55, side * 0.85, 0.3],
      min: 0.02,
      depthBias: 1.2,
      detail: eyeDetail,
    });
  }
  const toothAt: Vec3 = [headF + 10.6, 0, headZ - 6.2 - tilt * 8];
  list.push({
    c: toothAt,
    r: [0, 0, 0],
    tones: MUZZLE,
    outline: false,
    normal: [1, 0, -0.35],
    min: -0.25,
    depthBias: 1.4,
    at: toothAt,
    custom: (ctx, heading) => {
      const p = projectPoint(toothAt, heading);
      const w = 1.55;
      const h = 3.1;
      ctx.fillStyle = P.cream;
      ctx.strokeStyle = P.ink;
      ctx.lineWidth = 0.6;
      for (const dx of [-w - 0.15, 0.15]) {
        ctx.beginPath();
        ctx.roundRect(p.x + dx, p.y - 0.4, w, h, [0, 0, 0.6, 0.6]);
        ctx.fill();
        ctx.stroke();
      }
    },
  });
  if (build !== 0) {
    // Front paws gripping a little mallet: raised overhead (1) or striking the ground ahead (2).
    const raised = build === 1;
    const grip: Vec3 = raised ? [12, 0, 25] : [20, 0, 8];
    const malletAt: Vec3 = raised ? [9, 0, 40] : [31, 0, 4.6];
    list.push({
      c: malletAt,
      r: [0, 0, 0],
      tones: MALLET,
      outline: false,
      at: malletAt,
      custom: (ctx, heading) => {
        const a = projectPoint(grip, heading);
        const b = projectPoint(malletAt, heading);
        ctx.lineCap = 'round';
        ctx.strokeStyle = P.ink;
        ctx.lineWidth = 3.6;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.strokeStyle = '#e0b070';
        ctx.lineWidth = 1.9;
        ctx.stroke();
        // The mallet head lies across the handle: shape from the turned heading, centre from the real one.
        const shape = projectEllipsoid([0, 0, 0], [4.4, 6.6, 4.4], heading + Math.PI / 2);
        ctx.lineWidth = OUTLINE * 2;
        ctx.strokeStyle = P.ink;
        ctx.beginPath();
        ctx.ellipse(b.x, b.y, shape.rx, shape.ry, shape.rotation, 0, Math.PI * 2);
        ctx.stroke();
        shadedEllipse(ctx, b.x, b.y, shape.rx, shape.ry, shape.rotation, MALLET);
      },
    });
    for (const side of [-1, 1] as const) {
      const at: Vec3 = [grip[0], side * 3.2, grip[2] - 0.5];
      list.push({ c: at, r: [3.4, 2.9, 2.8], tones: PAW, inner: true, depthBias: 0.3 });
    }
  }
  return list;
};

type Placed = { part: Part; e: ScreenEllipse; depth: number };

const paintFrame = (ctx: CanvasRenderingContext2D, heading: number, pose: Pose): void => {
  const placed: Placed[] = [];
  for (const part of parts(pose)) {
    if (part.normal && facingCamera(part.normal, heading) <= (part.min ?? 0)) continue;
    const e = projectEllipsoid(part.c, part.r, heading, part.pitch ?? 0);
    const depth = (part.at ? projectPoint(part.at, heading).depth : e.depth) + (part.depthBias ?? 0);
    placed.push({ part, e, depth });
  }
  // Silhouette: every solid part's outline first (one path), so fills cover the inner edges.
  const outline = new Path2D();
  for (const { part, e } of placed) {
    if (part.outline === false || part.custom) continue;
    addEllipse(outline, e.x, e.y, e.rx, e.ry, e.rotation);
  }
  ctx.strokeStyle = P.ink;
  ctx.lineWidth = OUTLINE * 2;
  ctx.stroke(outline);
  placed.sort((a, b) => a.depth - b.depth);
  for (const { part, e } of placed) {
    if (part.custom) {
      part.custom(ctx, heading);
      continue;
    }
    shadedEllipse(ctx, e.x, e.y, e.rx, e.ry, e.rotation, part.tones);
    part.detail?.(ctx, e, heading, part.pitch ?? 0);
    if (part.inner) {
      ctx.strokeStyle = 'rgba(43, 26, 14, 0.5)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.ellipse(e.x, e.y, e.rx, e.ry, e.rotation, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
};

export type Atlas = { canvas: HTMLCanvasElement; resolution: number; frames: { name: string; x: number; y: number; w: number; h: number }[] };

/** All eight facings x seven poses in one canvas (columns are facings, rows poses). */
export const paintBeaverAtlas = (resolution: number = BEAVER.res): Atlas => {
  const fw = BEAVER.w * resolution;
  const fh = BEAVER.h * resolution;
  const [c, ctx] = canvas(fw * VIEWS, fh * BEAVER_POSES);
  const frames: Atlas['frames'] = [];
  for (let view = 0; view < VIEWS; view += 1) {
    for (let pose = 0; pose < BEAVER_POSES; pose += 1) {
      ctx.save();
      ctx.translate(view * fw, pose * fh);
      ctx.beginPath();
      ctx.rect(0, 0, fw, fh);
      ctx.clip();
      ctx.scale(resolution, resolution);
      ctx.translate(BEAVER.ox, BEAVER.oy);
      paintFrame(ctx, viewAngle(view), poseOf(pose));
      ctx.restore();
      frames.push({ name: beaverFrame(view, pose), x: view * fw, y: pose * fh, w: fw, h: fh });
    }
  }
  return { canvas: c, resolution, frames };
};

/** Same atlas, yielding between poses so a mobile lobby keeps responding. */
export const paintBeaverAtlasAsync = async (resolution: number, pause: () => Promise<void>): Promise<Atlas> => {
  const fw = BEAVER.w * resolution;
  const fh = BEAVER.h * resolution;
  const [c, ctx] = canvas(fw * VIEWS, fh * BEAVER_POSES);
  const frames: Atlas['frames'] = [];
  for (let view = 0; view < VIEWS; view += 1) {
    for (let pose = 0; pose < BEAVER_POSES; pose += 1) {
      ctx.save();
      ctx.translate(view * fw, pose * fh);
      ctx.beginPath();
      ctx.rect(0, 0, fw, fh);
      ctx.clip();
      ctx.scale(resolution, resolution);
      ctx.translate(BEAVER.ox, BEAVER.oy);
      paintFrame(ctx, viewAngle(view), poseOf(pose));
      ctx.restore();
      frames.push({ name: beaverFrame(view, pose), x: view * fw, y: pose * fh, w: fw, h: fh });
      await pause();
    }
  }
  return { canvas: c, resolution, frames };
};

/** One frame on its own canvas (map snapshots draw the beaver at its start). */
export const paintBeaverFrame = (view: number, pose: number): HTMLCanvasElement => {
  const [c, ctx] = canvas(BEAVER.w * BEAVER.res, BEAVER.h * BEAVER.res);
  ctx.scale(BEAVER.res, BEAVER.res);
  ctx.translate(BEAVER.ox, BEAVER.oy);
  paintFrame(ctx, viewAngle(view), poseOf(pose));
  return c;
};
