/**
 * Pure maths behind the 3/4 look (no DOM, so it runs in Node tests).
 *
 * The map stays top-down, but characters and props are drawn as if seen by
 * an orthographic camera tilted toward the south: ground depth is
 * foreshortened by `TILT.ground` and height rises up the screen by
 * `TILT.height`. One light comes from the upper left (warm, golden hour),
 * so highlights sit up and left and shadows fall down and right.
 */

export type Vec3 = readonly [number, number, number];

/** cos and sin of the camera tilt (about 53 degrees from straight down). */
export const TILT = { ground: 0.6, height: 0.8 } as const;

/** Screen direction toward the light (unit vector, up and to the left). */
export const LIGHT = { x: -0.56, y: -0.83 } as const;

/** Ground offset of a cast shadow per pixel of on-screen height (down and to the right). */
export const SHADOW_SLOPE = { x: 0.44, y: 0.24 } as const;

/** Eight facings, clockwise from east on screen (y grows down): E, SE, S, SW, W, NW, N, NE. */
export const VIEWS = 8;

/** Radians (clockwise from east) of an engine facing index (0-255). */
export const facingAngle = (facing: number): number => (facing / 256) * Math.PI * 2;

/** The nearest of the eight drawn facings for a screen angle. */
export const viewOf = (angle: number): number => {
  const step = (Math.PI * 2) / VIEWS;
  return (((Math.round(angle / step) % VIEWS) + VIEWS) % VIEWS) as number;
};

/** The screen angle a view was drawn at. */
export const viewAngle = (view: number): number => (view * Math.PI * 2) / VIEWS;

/** Wraps an angle into (-PI, PI]. */
export const wrapAngle = (a: number): number => {
  const t = Math.atan2(Math.sin(a), Math.cos(a));
  return t === -Math.PI ? Math.PI : t;
};

/**
 * A rotation for a symmetric sprite (a log) that keeps its painted top side
 * toward the light: the same line, turned by half a turn when needed, so the
 * result lies in (-PI/2, PI/2].
 */
export const uprightAngle = (a: number): number => {
  let t = wrapAngle(a);
  if (t > Math.PI / 2) t -= Math.PI;
  else if (t <= -Math.PI / 2) t += Math.PI;
  return t;
};

/** Ground-plane directions of a body heading `heading` and pitched up by `pitch`. */
const axes = (heading: number, pitch: number): { f: Vec3; l: Vec3; z: Vec3 } => {
  const c = Math.cos(heading);
  const s = Math.sin(heading);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return {
    f: [cp * c, cp * s, sp],
    l: [-s, c, 0],
    z: [-sp * c, -sp * s, cp],
  };
};

/** Screen position of a ground-space point (x east, y south, z up). */
const toScreen = (p: Vec3): { x: number; y: number; depth: number } => ({
  x: p[0],
  y: p[1] * TILT.ground - p[2] * TILT.height,
  depth: p[1] * TILT.height + p[2] * TILT.ground,
});

/**
 * Projects a point given in a body's local frame (forward, left-to-right,
 * up) for a body facing `heading` on screen. `depth` grows toward the
 * viewer, so painting in ascending depth order hides the far side.
 */
export const projectPoint = (local: Vec3, heading: number, pitch = 0): { x: number; y: number; depth: number } => {
  const a = axes(heading, pitch);
  const g: Vec3 = [
    local[0] * a.f[0] + local[1] * a.l[0] + local[2] * a.z[0],
    local[0] * a.f[1] + local[1] * a.l[1] + local[2] * a.z[1],
    local[0] * a.f[2] + local[1] * a.l[2] + local[2] * a.z[2],
  ];
  return toScreen(g);
};

/** How much a local surface direction faces the camera (-1 away .. 1 toward). */
export const facingCamera = (normal: Vec3, heading: number, pitch = 0): number => {
  const a = axes(heading, pitch);
  const len = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const gy = (normal[0] * a.f[1] + normal[1] * a.l[1] + normal[2] * a.z[1]) / len;
  const gz = (normal[0] * a.f[2] + normal[1] * a.l[2] + normal[2] * a.z[2]) / len;
  return gy * TILT.height + gz * TILT.ground;
};

export type ScreenEllipse = { x: number; y: number; rx: number; ry: number; rotation: number; depth: number };

/**
 * The screen outline of an ellipsoid (centre and semi-axes in the body's
 * local frame) under the tilted orthographic camera: exactly an ellipse,
 * found from the 2x2 shape matrix L·Lᵀ of the projected axes.
 */
export const projectEllipsoid = (center: Vec3, radii: Vec3, heading: number, pitch = 0): ScreenEllipse => {
  const a = axes(heading, pitch);
  const c = projectPoint(center, heading, pitch);
  const cols = [a.f, a.l, a.z].map((dir, i) => {
    const s = toScreen(dir);
    const r = radii[i]!;
    return [s.x * r, s.y * r] as const;
  });
  let p = 0;
  let q = 0;
  let r = 0;
  for (const [u, v] of cols) {
    p += u * u;
    q += u * v;
    r += v * v;
  }
  const mid = (p + r) / 2;
  const diff = Math.sqrt(((p - r) / 2) ** 2 + q * q);
  const l1 = mid + diff;
  const l2 = Math.max(0, mid - diff);
  const rotation = 0.5 * Math.atan2(2 * q, p - r);
  return { x: c.x, y: c.y, rx: Math.sqrt(l1), ry: Math.sqrt(l2), rotation, depth: c.depth };
};

/**
 * The gradient focus inside a unit circle for an ellipse rotated by
 * `rotation` with radii (rx, ry): the point that faces the light, so a
 * radial gradient centred there shades the ellipse as a lit volume.
 */
export const lightFocus = (rx: number, ry: number, rotation: number, strength = 0.42): { x: number; y: number } => {
  const c = Math.cos(-rotation);
  const s = Math.sin(-rotation);
  const lx = (LIGHT.x * c - LIGHT.y * s) / Math.max(rx, 1e-6);
  const ly = (LIGHT.x * s + LIGHT.y * c) / Math.max(ry, 1e-6);
  const len = Math.hypot(lx, ly) || 1;
  return { x: (lx / len) * strength, y: (ly / len) * strength };
};

/** Ground offset of the shadow cast by a point `height` px above the ground. */
export const shadowOffset = (height: number): { x: number; y: number } => ({ x: height * SHADOW_SLOPE.x, y: height * SHADOW_SLOPE.y });

/** Walk-cycle pose for frame `k` of `frames`: a diagonal gait with a bob on the passing poses. */
export const walkPose = (k: number, frames = 4): { phase: number; stride: number; lift: [number, number]; bob: number; squash: number } => {
  const phase = (k / frames) * Math.PI * 2;
  const stride = Math.sin(phase);
  const swing = Math.cos(phase);
  // Passing poses (legs under the body) ride highest; contact poses squash down.
  const bob = Math.abs(swing);
  return { phase, stride, lift: [Math.max(0, swing), Math.max(0, -swing)], bob, squash: 1 - bob };
};

/**
 * Which end a bridge grows from: the end nearest the builder, so planks
 * run out from the bank the beaver is standing on.
 */
export const growFromEnd = (box: { x: number; y: number; w: number; h: number; horizontal: boolean }, builder: { x: number; y: number }): boolean => {
  const mid = box.horizontal ? box.x + box.w / 2 : box.y + box.h / 2;
  const at = box.horizontal ? builder.x : builder.y;
  return at > mid;
};

/** True when `p` lies inside the axis-aligned rectangle. */
export const inRect = (p: { x: number; y: number }, r: { x: number; y: number; w: number; h: number }): boolean =>
  p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
