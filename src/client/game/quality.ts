/** Presentation-only budgets. The engine and input cadence never depend on them. */
export type RenderQuality = 'high' | 'balanced' | 'low';

export const QUALITY_LIMITS: Readonly<Record<RenderQuality, { ratio: number; pixels: number }>> = {
  high: { ratio: 2, pixels: 2_000_000 },
  balanced: { ratio: 1.5, pixels: 1_200_000 },
  low: { ratio: 1, pixels: 750_000 },
};

/** Watches real frame timestamps, independent of Phaser's smoothed delta.
 * Two slow one-second windows lower quality. No upgrades during a round:
 * oscillating resolution is more distracting than a consistently lighter map.
 */
export class FrameBudget {
  private level: RenderQuality;
  private limit = 60;
  private last: number | null = null;
  private warmUntil = 0;
  private duration = 0;
  private frames = 0;
  private slow = 0;
  private badWindows = 0;

  constructor(touch: boolean, performanceMode = false) {
    this.level = performanceMode || touch ? 'low' : 'high';
    if (performanceMode) this.limit = 30;
  }

  get quality(): RenderQuality {
    return this.level;
  }

  get fps(): number {
    return this.limit;
  }

  observe(now: number, hidden = false): boolean {
    const last = this.last;
    this.last = now;
    if (hidden || last === null || now - last > 1000) {
      this.warmUntil = now + 1500;
      this.duration = this.frames = this.slow = this.badWindows = 0;
      if (hidden) this.last = null;
      return false;
    }
    const dt = now - last;
    if (dt <= 0 || now < this.warmUntil || this.limit === 30) return false;
    this.duration += dt;
    this.frames++;
    // A 60 FPS cap on a 90 Hz display naturally alternates 11/22 ms.
    // Count genuinely missed frames, rather than that healthy cadence.
    if (dt > (1000 / 60) * 1.7) this.slow++;
    // Time-based windows also recover promptly at 5–10 FPS. A steady 50 FPS
    // misses the 60 FPS budget too, even without individual long frames.
    if (this.duration < 1000 || this.frames < 3) return false;
    const overloaded = this.duration / this.frames > (1000 / 60) * 1.12 || this.slow / this.frames > 0.2;
    this.badWindows = overloaded ? this.badWindows + 1 : 0;
    this.duration = this.frames = this.slow = 0;
    if (this.badWindows < 2) return false;
    if (this.level === 'low') this.limit = 30;
    else this.level = this.level === 'high' ? 'balanced' : 'low';
    this.badWindows = 0;
    return true;
  }
}
