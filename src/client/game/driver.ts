import { IDLE_DIRECTION, type InputFrame } from '../../shared/contracts/api.ts';
import type { Game, GameEvent, RunSummary } from '../../shared/contracts/engine.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { RULES, RULES_V1 } from '../../shared/contracts/rules.ts';
import { createGame, stepGame, summarizeRun } from '../../shared/game/index.ts';

/**
 * Binds the shared engine to wall time, with no DOM or Phaser so it runs
 * unchanged in Node tests (GAMEPLAY "Simulation design", "Controls and
 * time behavior").
 *
 * Time base: tick k has completed once `now >= startAt + (k + 1) * 1000/30`,
 * so all 1,800 ticks are done exactly at `startAt + 60 s` and never later
 * or earlier. Rendering only reads the state; how often `advance` is called
 * (30, 60 or 120 frames a second, or after a long stall) never changes which
 * samples the engine sees.
 *
 * Sampling: the input source is called exactly once per input sample, in
 * order, at the tick that reads it (every third tick), and each result is
 * recorded as an InputFrame. A sample whose tick falls inside a hidden-page
 * interval, or that is processed more than `STALL_MS` late (timers throttled
 * without a visibility event), is neutral instead, without calling the
 * source; the engine is then fast-forwarded through it. No extra time is
 * ever granted: the clock decides how many ticks are due.
 *
 * Practice can pause (the time base shifts by the paused span); ranked
 * cannot.
 */

const RULES_1 = RULES[RULES_V1];
export const TICKS_PER_SECOND = RULES_1.ticksPerSecond;
export const TICKS_PER_SAMPLE = RULES_1.ticksPerSample;
export const DURATION_TICKS = RULES_1.durationTicks;
export const INPUT_SAMPLES = RULES_1.inputSamples;
export const TICK_MS = 1000 / TICKS_PER_SECOND;
/** Exactly 60,000 ms (computed without accumulating the inexact tick length). */
export const DURATION_MS = (DURATION_TICKS * 1000) / TICKS_PER_SECOND;
/** A sample processed this late without a hidden interval is treated as missed. */
export const STALL_MS = 1_000;

export type ControlSource = () => { direction: number; build: boolean };
export type DriverMode = 'ranked' | 'practice';

export type DriverOptions = {
  manifest: DailyManifest;
  mode: DriverMode;
  /** Clock instant (ms) at which tick 0 starts. */
  startAtMs: number;
  input: ControlSource;
};

export type Advance = {
  /** Events from every tick run by this call, in order. */
  events: GameEvent[];
  ticks: number;
  /** 0..1 progress from the previous to the current tick (render interpolation). */
  alpha: number;
  finished: boolean;
};

export type PlayerPose = { x: number; y: number };

const NEUTRAL = { direction: IDLE_DIRECTION, build: false } as const;

/** Ticks completed by `elapsedMs` after the start (integer maths, clamped). */
export const ticksDueAt = (elapsedMs: number): number => {
  if (!(elapsedMs > 0)) return 0;
  return Math.min(DURATION_TICKS, Math.floor((elapsedMs * TICKS_PER_SECOND) / 1000));
};

export class RoundDriver {
  readonly game: Game;
  readonly mode: DriverMode;
  readonly frames: InputFrame[] = [];
  private readonly input: ControlSource;
  private startAt: number;
  private pausedAt: number | null = null;
  private readonly hidden: { from: number; to: number }[] = [];
  private hiddenSince: number | null = null;
  private prev: PlayerPose;
  private endedEarly = false;

  constructor(options: DriverOptions) {
    this.game = createGame(options.manifest);
    this.mode = options.mode;
    this.input = options.input;
    this.startAt = options.startAtMs;
    this.prev = { x: this.game.state.playerX, y: this.game.state.playerY };
  }

  get startAtMs(): number {
    return this.startAt;
  }

  get finishAtMs(): number {
    return this.startAt + DURATION_MS;
  }

  get finished(): boolean {
    return this.game.state.finished || this.endedEarly;
  }

  get paused(): boolean {
    return this.pausedAt !== null;
  }

  /** The clock instant at which tick `tick` completes. */
  tickTime(tick: number): number {
    return this.startAt + ((tick + 1) * 1000) / TICKS_PER_SECOND;
  }

  /** Remaining round time at `now`, frozen while paused. */
  timeLeftMs(now: number): number {
    const at = this.pausedAt ?? now;
    if (this.finished) return 0;
    return Math.min(DURATION_MS, Math.max(0, this.finishAtMs - at));
  }

  /** Practice only. Returns false (and changes nothing) for ranked or a finished round. */
  pause(now: number): boolean {
    if (this.mode !== 'practice' || this.finished || this.pausedAt !== null) return false;
    this.pausedAt = now;
    return true;
  }

  resume(now: number): boolean {
    if (this.pausedAt === null) return false;
    this.startAt += Math.max(0, now - this.pausedAt);
    this.pausedAt = null;
    return true;
  }

  /** The page became hidden at `now`: samples due from now on are neutral until it shows again. */
  markHidden(now: number): void {
    if (this.hiddenSince === null) this.hiddenSince = now;
  }

  markVisible(now: number): void {
    if (this.hiddenSince === null) return;
    this.hidden.push({ from: this.hiddenSince, to: now });
    this.hiddenSince = null;
  }

  private wasHidden(at: number): boolean {
    if (this.hiddenSince !== null && at >= this.hiddenSince) return true;
    return this.hidden.some((span) => at >= span.from && at < span.to);
  }

  /** Runs every tick that is due at `now`. */
  advance(now: number): Advance {
    const state = this.game.state;
    const events: GameEvent[] = [];
    if (this.finished || this.pausedAt !== null) {
      return { events, ticks: 0, alpha: 1, finished: this.finished };
    }
    const elapsed = now - this.startAt;
    const due = ticksDueAt(elapsed);
    let ticks = 0;
    while (state.tick < due && !state.finished) {
      const tick = state.tick;
      let frame: InputFrame | null = null;
      if (tick % TICKS_PER_SAMPLE === 0) {
        const sample = tick / TICKS_PER_SAMPLE;
        const at = this.tickTime(tick);
        const missed = this.wasHidden(at) || now - at > STALL_MS;
        const read = missed ? NEUTRAL : this.input();
        frame = { sample, direction: read.direction, build: read.build };
        this.frames.push(frame);
      }
      this.prev = { x: state.playerX, y: state.playerY };
      events.push(...stepGame(this.game, frame));
      ticks += 1;
    }
    const alpha = state.finished ? 1 : Math.min(1, Math.max(0, (elapsed * TICKS_PER_SECOND) / 1000 - state.tick));
    return { events, ticks, alpha, finished: this.finished };
  }

  /** The beaver's render position between the previous and current tick. */
  pose(alpha: number): PlayerPose {
    const state = this.game.state;
    const a = Math.min(1, Math.max(0, alpha));
    return { x: this.prev.x + (state.playerX - this.prev.x) * a, y: this.prev.y + (state.playerY - this.prev.y) * a };
  }

  /** Practice: stop now with the samples so far. */
  end(): void {
    if (this.mode === 'practice' && !this.game.state.finished) this.endedEarly = true;
  }

  get wasEndedEarly(): boolean {
    return this.endedEarly;
  }

  summary(): RunSummary {
    return summarizeRun(this.game);
  }
}
