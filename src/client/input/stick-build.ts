/** A deliberate pair of short stationary taps; steering never waits for a tap timer. */
export const TAP_SLOP = 10;
export const TAP_MAX_MS = 220;
export const DOUBLE_TAP_MS = 320;

export class StickBuildGesture {
  private press: { id: number; x: number; y: number; at: number } | null = null;
  private previous: { x: number; y: number; at: number } | null = null;

  down(id: number, x: number, y: number, at: number): void {
    if (this.press) { this.reset(); return; }
    this.press = { id, x, y, at };
  }

  move(id: number, x: number, y: number): void {
    const p = this.press;
    if (p?.id === id && Math.hypot(x - p.x, y - p.y) > TAP_SLOP) this.reset();
  }

  up(id: number, x: number, y: number, at: number): boolean {
    const p = this.press;
    this.press = null;
    if (!p || p.id !== id || at < p.at || at - p.at > TAP_MAX_MS || Math.hypot(x - p.x, y - p.y) > TAP_SLOP) {
      this.previous = null;
      return false;
    }
    const last = this.previous;
    if (last && at >= last.at && at - last.at <= DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) <= TAP_SLOP * 2) {
      this.previous = null;
      return true;
    }
    this.previous = { x, y, at };
    return false;
  }

  reset(): void { this.press = this.previous = null; }
}
