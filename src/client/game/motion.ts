/**
 * Motion helpers for the playfield, as pure maths (no Phaser or DOM) so they
 * are unit-tested in Node. Everything here is presentation: it shapes how
 * the engine's positions are drawn between and across ticks, never what
 * the engine decides.
 */

export type Point = { x: number; y: number };

const clamp01 = (t: number): number => Math.min(1, Math.max(0, t));

export const easeOutCubic = (t: number): number => 1 - (1 - clamp01(t)) ** 3;
export const easeInOutCubic = (t: number): number => {
  const c = clamp01(t);
  return c < 0.5 ? 4 * c * c * c : 1 - (-2 * c + 2) ** 3 / 2;
};
/** Overshoots a little past 1 before settling (a soft "pop"). */
export const easeOutBack = (t: number, overshoot = 1.4): number => {
  const c = clamp01(t) - 1;
  return 1 + (overshoot + 1) * c * c * c + overshoot * c * c;
};

/** Exponential approach from `from` toward `to` over `dtMs` (frame-rate independent, never past `to`). */
export const ease = (from: number, to: number, dtMs: number, tauMs: number): number => {
  if (tauMs <= 0) return to;
  if (!(dtMs > 0)) return from;
  return to + (from - to) * Math.exp(-Math.min(dtMs, 250) / tauMs);
};

/**
 * Keeps a drawn position on its interpolated target while it moves the way
 * the engine moves things (at most `maxSpeed` units per second), and glides
 * over anything faster: a live rollback correction, a resync or a stall.
 * Ordinary motion is drawn exactly where interpolation puts it; a jump is
 * absorbed into an offset that decays over about `tauMs`, while the drawn
 * point still keeps pace with the target. Past `snap` units it simply jumps.
 */
export class PoseSmoother {
  private drawn: Point | null = null;
  private readonly maxSpeed: number;
  private readonly snap: number;
  private readonly tauMs: number;

  constructor(options: { maxSpeed: number; snap: number; tauMs?: number }) {
    this.maxSpeed = options.maxSpeed;
    this.snap = options.snap;
    this.tauMs = options.tauMs ?? 110;
  }

  /** The point drawn last (null before the first update). */
  get point(): Point | null {
    return this.drawn;
  }

  reset(to: Point | null = null): void {
    this.drawn = to ? { x: to.x, y: to.y } : null;
  }

  /** Advances by `dtMs` toward `target`; `exact` (reduced motion) draws the target as is. */
  update(target: Point, dtMs: number, exact = false): Point {
    const prev = this.drawn;
    if (!prev || exact) {
      this.drawn = { x: target.x, y: target.y };
      return this.drawn;
    }
    const dx = target.x - prev.x;
    const dy = target.y - prev.y;
    const gap = Math.hypot(dx, dy);
    const dt = Math.max(0, Math.min(dtMs, 250));
    // What the engine could plausibly have moved since the last frame (with slack for timer jitter).
    const pace = (this.maxSpeed * dt * 1.3) / 1000 + this.maxSpeed * 0.01;
    if (gap <= pace || gap > this.snap) {
      this.drawn = { x: target.x, y: target.y };
      return this.drawn;
    }
    // Keep pace along the gap, and close the excess exponentially.
    const excess = gap - pace;
    const left = excess * Math.exp(-dt / this.tauMs);
    const k = (gap - left) / gap;
    this.drawn = { x: prev.x + dx * k, y: prev.y + dy * k };
    return this.drawn;
  }
}

/**
 * A damped spring around 0, for squash and stretch: `kick` it and read
 * `value` each frame. Frame-rate independent (sub-stepped), settles in
 * about a third of a second with one small rebound.
 */
export class Spring {
  value = 0;
  private velocity = 0;
  private readonly stiffness: number;
  private readonly damping: number;

  constructor(stiffness = 260, damping = 16) {
    this.stiffness = stiffness;
    this.damping = damping;
  }

  kick(velocity: number): void {
    this.velocity += velocity;
  }

  reset(): void {
    this.value = 0;
    this.velocity = 0;
  }

  step(dtMs: number): number {
    let left = Math.max(0, Math.min(dtMs, 100)) / 1000;
    while (left > 0) {
      const h = Math.min(left, 1 / 120);
      const accel = -this.stiffness * this.value - this.damping * this.velocity;
      this.velocity += accel * h;
      this.value += this.velocity * h;
      left -= h;
    }
    if (Math.abs(this.value) < 1e-4 && Math.abs(this.velocity) < 1e-3) {
      this.value = 0;
      this.velocity = 0;
    }
    return this.value;
  }
}
