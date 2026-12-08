/**
 * The carried-log train is presentation only (GAMEPLAY "Collection and
 * carrying" 4-5): the beaver's recent path is recorded and each carried log
 * is placed a fixed arc length behind the one before it. Nothing here
 * collides or affects the engine.
 */

export type Pose = { x: number; y: number; angle: number };

/** World units between the beaver and the first log, and between logs. */
export const TRAIN_LEAD = 820;
export const TRAIN_SPACING = 690;
/** The path is sampled at this spacing. */
const STEP = 48;

export class TrainPath {
  private readonly points: { x: number; y: number }[] = [];
  private readonly maxLength: number;

  constructor(capacity = 12) {
    this.maxLength = TRAIN_LEAD + TRAIN_SPACING * (capacity + 1);
  }

  /** Records the head position (world units); call every rendered frame. */
  push(x: number, y: number): void {
    const last = this.points[this.points.length - 1];
    if (last && Math.hypot(x - last.x, y - last.y) < STEP) return;
    this.points.push({ x, y });
    // Trim the tail beyond what the longest train needs.
    let length = 0;
    for (let i = this.points.length - 1; i > 0; i -= 1) {
      const a = this.points[i]!;
      const b = this.points[i - 1]!;
      length += Math.hypot(a.x - b.x, a.y - b.y);
      if (length > this.maxLength) {
        this.points.splice(0, i - 1);
        break;
      }
    }
  }

  /** The pose `distance` units back along the path from `head`. */
  at(distance: number, head: { x: number; y: number }): Pose {
    let remaining = distance;
    let ax = head.x;
    let ay = head.y;
    let angle = 0;
    for (let i = this.points.length - 1; i >= 0; i -= 1) {
      const p = this.points[i]!;
      const segment = Math.hypot(ax - p.x, ay - p.y);
      if (segment > 0) angle = Math.atan2(ay - p.y, ax - p.x);
      if (segment >= remaining && segment > 0) {
        const t = remaining / segment;
        return { x: ax + (p.x - ax) * t, y: ay + (p.y - ay) * t, angle };
      }
      remaining -= segment;
      ax = p.x;
      ay = p.y;
    }
    // Path too short (just started): bunch the rest behind the oldest point.
    return { x: ax - Math.cos(angle) * remaining * 0.15, y: ay - Math.sin(angle) * remaining * 0.15, angle };
  }

  /** Poses for `count` logs behind `head`, nearest first. */
  slots(count: number, head: { x: number; y: number }): Pose[] {
    const out: Pose[] = [];
    let cursor = this.points.length - 1;
    let ax = head.x;
    let ay = head.y;
    let travelled = 0;
    let angle = 0;
    // All targets are ordered along the same path. Walk it once rather than
    // starting from the head again for each of up to twelve logs per racer.
    for (let i = 0; i < count; i++) {
      const distance = TRAIN_LEAD + i * TRAIN_SPACING;
      while (cursor >= 0) {
        const p = this.points[cursor]!;
        const segment = Math.hypot(ax - p.x, ay - p.y);
        if (segment > 0) angle = Math.atan2(ay - p.y, ax - p.x);
        if (segment > 0 && travelled + segment >= distance) {
          const t = (distance - travelled) / segment;
          out.push({ x: ax + (p.x - ax) * t, y: ay + (p.y - ay) * t, angle });
          break;
        }
        travelled += segment;
        ax = p.x;
        ay = p.y;
        cursor--;
      }
      if (cursor < 0) {
        const remaining = distance - travelled;
        out.push({ x: ax - Math.cos(angle) * remaining * 0.15, y: ay - Math.sin(angle) * remaining * 0.15, angle });
      }
    }
    return out;
  }

  reset(x: number, y: number): void {
    this.points.length = 0;
    this.points.push({ x, y });
  }
}

/** How far (px) carried log `index` lifts off the ground as the beaver walks: a hop per stride, each log a beat behind the one ahead. */
export const logBounce = (walked: number, index: number, height = 2.6): number => Math.abs(Math.sin(walked / 19 - index * 0.85)) * height;

/**
 * Points along a rope hanging between `a` and `b`: a quadratic curve whose
 * middle drops `sag` px (gravity is down the screen). Includes both ends.
 */
export const ropeSag = (a: { x: number; y: number }, b: { x: number; y: number }, sag: number, segments = 6): { x: number; y: number }[] => {
  const cx = (a.x + b.x) / 2;
  const cy = (a.y + b.y) / 2 + sag * 2;
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const u = 1 - t;
    out.push({ x: u * u * a.x + 2 * u * t * cx + t * t * b.x, y: u * u * a.y + 2 * u * t * cy + t * t * b.y });
  }
  return out;
};
