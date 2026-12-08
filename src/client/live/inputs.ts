import type { InputSample } from '../../shared/contracts/engine.ts';
import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';

/**
 * Every slot's input samples for one match, as far as this client knows them.
 *
 * Each cell is one of:
 *  - KNOWN (0..256): the value the server stored (or, for our own slot, the
 *    value we sampled and are sending);
 *  - MISSING (-2): final with no value: the engine repeats the slot's
 *    previous direction without a build (the server's rule after a deadline);
 *  - UNKNOWN (-1): not heard yet. The simulation predicts it exactly like
 *    MISSING (repeat previous, no build), so a sample that never arrives
 *    needs no correction.
 *
 * `dirtyFrom` is the earliest sample whose effective value changed since the
 * simulation last consumed it; the rollback re-simulates from there.
 */

export const SAMPLES = 600;
const UNKNOWN = -1;
const MISSING = -2;

export type SampleRun = { from: number; directions: readonly (number | null)[]; builds: readonly number[] };

export class InputTable {
  readonly players: number;
  private readonly directions: Int16Array[];
  private readonly builds: Uint8Array[];
  /** Per slot: every sample below this is KNOWN or MISSING. */
  private readonly contiguous: Int32Array;
  /** Per slot: the highest sample index heard about (gap detection). */
  private readonly highest: Int32Array;
  private dirty = Number.POSITIVE_INFINITY;

  constructor(players: number) {
    this.players = players;
    this.directions = Array.from({ length: players }, () => new Int16Array(SAMPLES).fill(UNKNOWN));
    this.builds = Array.from({ length: players }, () => new Uint8Array(SAMPLES));
    this.contiguous = new Int32Array(players);
    this.highest = new Int32Array(players).fill(-1);
  }

  /** The sample the engine gets for a slot: null for UNKNOWN or MISSING (repeat previous). */
  sampleFor(slot: number, sample: number): InputSample | null {
    const direction = this.directions[slot]?.[sample] ?? UNKNOWN;
    if (direction < 0) return null;
    return { sample, direction, build: this.builds[slot]![sample] === 1 };
  }

  /** Raw state for tests and the HUD: a direction, 'missing' or 'unknown'. */
  cell(slot: number, sample: number): number | 'missing' | 'unknown' {
    const direction = this.directions[slot]?.[sample] ?? UNKNOWN;
    return direction === UNKNOWN ? 'unknown' : direction === MISSING ? 'missing' : direction;
  }

  isFinal(slot: number, sample: number): boolean {
    return (this.directions[slot]?.[sample] ?? UNKNOWN) !== UNKNOWN;
  }

  /**
   * Records one sample. `authoritative` (the server's snapshot, or an ack
   * that our own sample was late) may overwrite; otherwise the first value
   * wins, as on the server. Returns whether the effective value changed.
   */
  set(slot: number, sample: number, direction: number | null, build: boolean, authoritative = false): boolean {
    const row = this.directions[slot];
    if (!row || sample < 0 || sample >= SAMPLES) return false;
    const next = direction === null ? MISSING : direction;
    const nextBuild = direction !== null && build ? 1 : 0;
    const prev = row[sample]!;
    if (prev !== UNKNOWN && !authoritative) return false;
    if (sample > this.highest[slot]!) this.highest[slot] = sample;
    // UNKNOWN/MISSING repeats the last direction, without a build. Receiving
    // that same held direction confirms our prediction; replaying it only
    // burns frame time (especially with seven remote players).
    const needsPrediction = (prev < 0) !== (next < 0);
    const predicted = needsPrediction ? (this.lastKnown(slot, sample - 1) ?? IDLE_DIRECTION) : IDLE_DIRECTION;
    const effectivePrev = prev < 0 ? predicted : prev;
    const effectiveNext = next < 0 ? predicted : next;
    const changed = effectivePrev !== effectiveNext || this.builds[slot]![sample] !== nextBuild;
    row[sample] = next;
    this.builds[slot]![sample] = nextBuild;
    this.advanceContiguous(slot);
    if (changed && sample < this.dirty) this.dirty = sample;
    return changed;
  }

  /** Applies a run of samples (a realtime message or one slot of a snapshot). */
  apply(slot: number, run: SampleRun, authoritative = false): void {
    const builds = new Set(run.builds);
    run.directions.forEach((direction, i) => {
      const sample = run.from + i;
      this.set(slot, sample, direction, builds.has(sample), authoritative);
    });
  }

  /** Every sample up to `through` is final: anything still UNKNOWN becomes MISSING (no rollback needed). */
  finalizeThrough(through: number): void {
    const last = Math.min(SAMPLES - 1, through);
    for (let slot = 0; slot < this.players; slot += 1) {
      const row = this.directions[slot]!;
      for (let sample = this.contiguous[slot]!; sample <= last; sample += 1) {
        if (row[sample] === UNKNOWN) row[sample] = MISSING;
      }
      this.advanceContiguous(slot);
    }
  }

  private advanceContiguous(slot: number): void {
    const row = this.directions[slot]!;
    let k = this.contiguous[slot]!;
    while (k < SAMPLES && row[k] !== UNKNOWN) k += 1;
    this.contiguous[slot] = k;
  }

  /** Samples below this are final for every slot. */
  confirmedBelow(): number {
    let min = SAMPLES;
    for (let slot = 0; slot < this.players; slot += 1) min = Math.min(min, this.contiguous[slot]!);
    return min;
  }

  /** The first sample index the server should resend to fill every slot's gaps. */
  firstUnknown(): number {
    return this.confirmedBelow();
  }

  /** True when some slot has a hole below a sample it already reported (a missed message). */
  hasGap(): boolean {
    for (let slot = 0; slot < this.players; slot += 1) {
      if (this.highest[slot]! >= this.contiguous[slot]!) return true;
    }
    return false;
  }

  /** The earliest changed sample since the last call (Infinity when none), and resets it. */
  takeDirty(): number {
    const dirty = this.dirty;
    this.dirty = Number.POSITIVE_INFINITY;
    return dirty;
  }

  /** A slot's latest known direction at or before `sample` (for drawing intent), or null. */
  lastKnown(slot: number, sample: number): number | null {
    const row = this.directions[slot];
    if (!row) return null;
    for (let k = Math.min(sample, SAMPLES - 1); k >= 0; k -= 1) if (row[k]! >= 0) return row[k]!;
    return null;
  }
}
