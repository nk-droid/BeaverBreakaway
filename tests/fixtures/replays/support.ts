/**
 * Test support for the engine suites (A10): synthetic manifests drawn as
 * ASCII, input scripts, tick-by-tick stepping, and the run-length frame
 * format used by the golden replay fixtures in this directory.
 */
import { readFileSync } from 'node:fs';
import type { GameEvent, InputSample } from '../../../src/shared/contracts/engine.ts';
import {
  parseManifest,
  withContentHash,
  type BridgeSpec,
  type DailyManifest,
  type LogSpec,
  type Position,
} from '../../../src/shared/contracts/manifest.ts';
import { RULES, RULES_V1 } from '../../../src/shared/contracts/rules.ts';
import { dayWindow, isoOf } from '../../../src/shared/contracts/time.ts';
import { stepGame } from '../../../src/shared/game/index.ts';
import type { Game } from '../../../src/shared/contracts/engine.ts';

export const RULES1 = RULES[RULES_V1];
export const TILE = RULES1.tileSize;
export const SIDE = RULES1.worldTiles;
export const IDLE = RULES1.idleDirection;
export const SAMPLES = RULES1.inputSamples;
export const TICKS = RULES1.durationTicks;

export const repoPath = (relative: string): URL => new URL(`../../../${relative}`, import.meta.url);

export const M0_PATH = 'content/fixtures/m0-fixture.json';
export const loadM0 = (): DailyManifest =>
  JSON.parse(readFileSync(repoPath(M0_PATH), 'utf8')) as DailyManifest;

/** Center of tile (tx, ty) in world units. */
export const center = (tx: number, ty: number): Position => ({
  positionX: tx * TILE + TILE / 2,
  positionY: ty * TILE + TILE / 2,
});
export const at = (positionX: number, positionY: number): Position => ({ positionX, positionY });
export const cell = (tx: number, ty: number): number => ty * SIDE + tx;
export const log = (id: string, position: Position): LogSpec => ({ id, ...position });

const LEGEND: Record<string, number> = { '.': 0, '=': 1, '~': 2, T: 3, R: 4 };

export type MapSpec = {
  /** Up to 24 rows of up to 24 characters; missing tiles are grass. */
  rows?: readonly string[];
  start: Position;
  lodge?: Position;
  logs?: readonly LogSpec[];
  bridges?: readonly BridgeSpec[];
};

/**
 * A structurally valid manifest (it passes parseManifest) for a drawn map.
 * Legend: `.` grass, `=` path, `~` water, `T` tree, `R` rock.
 */
export const makeManifest = (spec: MapSpec): DailyManifest => {
  const tiles = new Array<number>(SIDE * SIDE).fill(0);
  (spec.rows ?? []).forEach((row, y) => {
    [...row].forEach((char, x) => {
      const tile = LEGEND[char];
      if (tile === undefined) throw new Error(`unknown map character ${char}`);
      tiles[cell(x, y)] = tile;
    });
  });
  const day = '2026-12-04';
  const window = dayWindow(day);
  const manifest = withContentHash({
    schemaVersion: 1,
    challengeId: 'engine-test-map',
    dailyNumber: 1,
    dayKey: day,
    title: 'Engine test map',
    description: 'A synthetic map for engine tests.',
    templateId: 'engine-test',
    templateVersion: 1,
    generatorVersion: 'engine-test-1',
    rulesVersion: RULES_V1,
    seed: 1,
    opensAt: isoOf(window.opensAt),
    closesAt: isoOf(window.closesAt),
    durationTicks: 1800,
    world: { widthTiles: 24, heightTiles: 24, tileSizeUnits: 1024, tiles },
    playerStart: spec.start,
    lodge: { ...(spec.lodge ?? center(22, 22)), bankRadius: RULES1.bankRadius },
    logs: spec.logs === undefined || spec.logs.length === 0 ? [log('log-far', center(22, 1))] : [...spec.logs],
    bridges: [...(spec.bridges ?? [])],
  });
  const parsed = parseManifest(JSON.parse(JSON.stringify(manifest)));
  if (!parsed.ok) throw new Error(`invalid test manifest: ${JSON.stringify(parsed.errors)}`);
  return manifest;
};

/** Builds a 600-sample transcript; anything not scripted is idle. */
export class Script {
  private readonly frames: InputSample[] = [];

  get length(): number {
    return this.frames.length;
  }

  /** Holds `direction` for `samples` samples. */
  move(direction: number, samples = 1, build = false): this {
    for (let i = 0; i < samples; i += 1) {
      this.frames.push({ sample: this.frames.length, direction, build });
    }
    return this;
  }

  idle(samples = 1): this {
    return this.move(IDLE, samples);
  }

  /** One sample with the build flag set (idle unless a direction is given). */
  build(direction = IDLE): this {
    return this.move(direction, 1, true);
  }

  /** Idles until the next sample index is `sample`. */
  until(sample: number): this {
    if (sample < this.frames.length) throw new Error(`script is already at sample ${this.frames.length}`);
    return this.idle(sample - this.frames.length);
  }

  done(): InputSample[] {
    if (this.frames.length > SAMPLES) throw new Error(`script has ${this.frames.length} samples`);
    return [...this.frames, ...new Script().move(IDLE, SAMPLES - this.frames.length).frames].map(
      (frame, sample) => ({ ...frame, sample })
    );
  }
}

export const idleScript = (): InputSample[] => new Script().done();

/**
 * A deterministic busy transcript: runs of 1-15 samples in a random
 * direction (or idle), a build press at the start of about one run in four.
 */
export const busyScript = (seed: number): InputSample[] => {
  let state = seed >>> 0;
  const next = (bound: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % bound;
  };
  const script = new Script();
  while (script.length < SAMPLES) {
    const direction = next(9) === 0 ? IDLE : next(256);
    const count = Math.min(1 + next(15), SAMPLES - script.length);
    script.move(direction, 1, next(4) === 0).move(direction, count - 1);
  }
  return script.done();
};

/** Steps up to `ticks` ticks (stopping when finished), feeding `frames`. */
export const advance = (game: Game, frames: readonly InputSample[], ticks: number): GameEvent[] => {
  const events: GameEvent[] = [];
  for (let i = 0; i < ticks && !game.state.finished; i += 1) {
    const tick = game.state.tick;
    const sample = tick % RULES1.ticksPerSample === 0 ? frames[tick / RULES1.ticksPerSample]! : null;
    events.push(...stepGame(game, sample));
  }
  return events;
};

/** Steps until state.tick === `tick`. */
export const advanceTo = (game: Game, frames: readonly InputSample[], tick: number): GameEvent[] =>
  advance(game, frames, tick - game.state.tick);

export const ofType = <T extends GameEvent['type']>(
  events: readonly GameEvent[],
  type: T
): Extract<GameEvent, { type: T }>[] =>
  events.filter((event): event is Extract<GameEvent, { type: T }> => event.type === type);

/** One run of identical samples in a golden fixture: [direction, build 0|1, count]. */
export type SampleRun = [direction: number, build: number, count: number];

export const decodeRuns = (runs: readonly SampleRun[]): InputSample[] => {
  const frames: InputSample[] = [];
  for (const [direction, build, count] of runs) {
    for (let i = 0; i < count; i += 1) frames.push({ sample: frames.length, direction, build: build === 1 });
  }
  return frames;
};
