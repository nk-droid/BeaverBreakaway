import type { InputSample } from '../../shared/contracts/engine.ts';
import type { LiveEvent, LiveGame } from '../../shared/contracts/live.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import type { LiveEngine } from './engine.ts';
import type { InputTable } from './inputs.ts';

/**
 * Rollback simulation of one live match. The current game is a prediction:
 * every sample not heard yet is treated as "repeat previous, no build",
 * which is also what the server does with a sample that never arrives.
 * A snapshot is kept at every sample boundary from a little below the
 * confirmed point up to now; when a sample changes, the game is restored to
 * the snapshot just before it and re-simulated to the current tick. That is
 * cheap: a whole 60 s match of 8 beavers re-simulates in a few milliseconds.
 *
 * Events are reported once per tick: ticks re-run by a rollback stay quiet,
 * since the renderer draws state, not history.
 */

export const TICKS_PER_SAMPLE = 3;
/** Snapshots kept below the confirmed point, for authoritative corrections that land late. */
const KEEP_BELOW_CONFIRMED = 20;
const SNAPSHOT_STRIDE = 2;
const MAX_SNAPSHOTS = 40;

export class LiveSimulation {
  readonly manifest: DailyManifest;
  readonly players: number;
  private readonly engine: LiveEngine;
  private readonly table: InputTable;
  private current: LiveGame;
  private readonly snapshots = new Map<number, LiveGame>();
  private reportedThrough = -1;
  /** Positions immediately before the current tick, including corrected/replayed ticks. */
  private readonly previous: { x: number; y: number }[];
  /** Diagnostics: rollbacks done and ticks re-simulated by them. */
  rollbacks = 0;
  resimulated = 0;

  constructor(engine: LiveEngine, manifest: DailyManifest, players: number, table: InputTable) {
    this.engine = engine;
    this.manifest = manifest;
    this.players = players;
    this.table = table;
    this.current = engine.createLiveGame(manifest, players);
    this.previous = this.current.state.beavers.map((b) => ({ x: b.playerX, y: b.playerY }));
  }

  get game(): LiveGame {
    return this.current;
  }

  get tick(): number {
    return this.current.state.tick;
  }

  /** One coherent interpolation pair, even after rollback or several catch-up ticks. */
  pose(slot: number, alpha: number): { x: number; y: number } {
    const before = this.previous[slot]!;
    const after = this.current.state.beavers[slot]!;
    const a = Math.min(1, Math.max(0, alpha));
    return { x: before.x + (after.playerX - before.x) * a, y: before.y + (after.playerY - before.y) * a };
  }

  /** Samples the current game has already read (sample k is read on tick 3k). */
  private samplesRead(): number {
    return Math.ceil(this.current.state.tick / TICKS_PER_SAMPLE);
  }

  private samplesAt(tick: number): (InputSample | null)[] {
    if (tick % TICKS_PER_SAMPLE !== 0) return [];
    const sample = tick / TICKS_PER_SAMPLE;
    return Array.from({ length: this.players }, (_, slot) => this.table.sampleFor(slot, sample));
  }

  private stepOnce(events: LiveEvent[] | null): void {
    const tick = this.current.state.tick;
    for (let slot = 0; slot < this.players; slot++) {
      const b = this.current.state.beavers[slot]!;
      this.previous[slot]!.x = b.playerX;
      this.previous[slot]!.y = b.playerY;
    }
    if (tick % TICKS_PER_SAMPLE === 0) {
      const sample = tick / TICKS_PER_SAMPLE;
      if (sample % SNAPSHOT_STRIDE === 0 && !this.snapshots.has(sample)) {
        this.snapshots.set(sample, this.engine.cloneLiveGame(this.current));
      }
    }
    const out = this.engine.stepLiveGame(this.current, this.samplesAt(tick));
    if (tick > this.reportedThrough) {
      this.reportedThrough = tick;
      events?.push(...out);
    }
  }

  /** Restores the state just before `sample` and re-simulates back to where the prediction was. */
  private rollback(sample: number): void {
    const resume = this.current.state.tick;
    let k = sample;
    while (k > 0 && !this.snapshots.has(k)) k -= 1;
    const snapshot = this.snapshots.get(k);
    this.current = snapshot ? this.engine.cloneLiveGame(snapshot) : this.engine.createLiveGame(this.manifest, this.players);
    if (!snapshot) k = 0;
    for (const key of [...this.snapshots.keys()]) if (key > k) this.snapshots.delete(key);
    this.rollbacks += 1;
    const from = this.current.state.tick;
    while (this.current.state.tick < resume && !this.current.state.finished) this.stepOnce(null);
    this.resimulated += this.current.state.tick - from;
  }

  /**
   * Corrects for every sample that changed since the last call, then runs
   * forward to `target` ticks. Returns the events of ticks not reported before.
   */
  advanceTo(target: number): LiveEvent[] {
    const dirty = this.table.takeDirty();
    if (dirty < this.samplesRead()) this.rollback(dirty);
    const events: LiveEvent[] = [];
    while (this.current.state.tick < target && !this.current.state.finished) this.stepOnce(events);
    this.prune();
    return events;
  }

  private prune(): void {
    const keepFrom = this.table.confirmedBelow() - KEEP_BELOW_CONFIRMED;
    if (keepFrom > 0) {
      for (const key of this.snapshots.keys()) if (key < keepFrom) this.snapshots.delete(key);
    }
    while (this.snapshots.size > MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.snapshots.delete(oldest);
    }
  }

  get snapshotCount(): number {
    return this.snapshots.size;
  }

  hash(): string {
    return this.engine.hashLiveState(this.current.state);
  }
}
