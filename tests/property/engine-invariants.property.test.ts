/**
 * G15: random valid control sequences, on the m0 fixture and on random maps
 * (obstacles, log stacks, bridges, starts on anchors), keep every GAMEPLAY
 * invariant after every tick, and replaying the same input twice gives the
 * same final state hash. Also: buildTarget names the bridge a press targets, and
 * replayRun answers junk transcripts with INPUT_INVALID instead of throwing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { BridgeSpec, DailyManifest, LogSpec, Position } from '../../src/shared/contracts/manifest.ts';
import {
  buildTarget,
  checkInvariants,
  cloneGame,
  createGame,
  hashGameState,
  replayRun,
  stepGame,
} from '../../src/shared/game/index.ts';
import { IDLE, SAMPLES, SIDE, TICKS, TILE, cell, center, loadM0, makeManifest, ofType } from '../fixtures/replays/support.ts';

const SPAN = SIDE * TILE;

/** Runs of a held direction; build never, on the first sample, or held. */
const framesArb: fc.Arbitrary<InputSample[]> = fc
  .array(
    fc.record({
      direction: fc.oneof(
        { weight: 1, arbitrary: fc.constant(IDLE) },
        { weight: 6, arbitrary: fc.integer({ min: 0, max: 255 }) }
      ),
      length: fc.integer({ min: 1, max: 40 }),
      build: fc.constantFrom('none', 'none', 'first', 'held'),
    }),
    { minLength: 1, maxLength: 120 }
  )
  .map((runs) => {
    const frames: InputSample[] = [];
    for (const run of runs) {
      for (let i = 0; i < run.length && frames.length < SAMPLES; i += 1) {
        const build = run.build === 'held' || (run.build === 'first' && i === 0);
        frames.push({ sample: frames.length, direction: run.direction, build });
      }
    }
    while (frames.length < SAMPLES) frames.push({ sample: frames.length, direction: IDLE, build: false });
    return frames;
  });

const clampUnits = (value: number): number => Math.max(0, Math.min(SPAN - 1, value));

/** Random maps clustered round tile (12, 12) so random walks meet everything. */
const mapArb: fc.Arbitrary<DailyManifest> = fc
  .record({
    obstacles: fc.array(
      fc.record({ x: fc.integer({ min: 3, max: 21 }), y: fc.integer({ min: 3, max: 21 }), tile: fc.constantFrom(2, 3, 4) }),
      { maxLength: 70 }
    ),
    scattered: fc.array(
      fc.record({ dx: fc.integer({ min: -6000, max: 6000 }), dy: fc.integer({ min: -6000, max: 6000 }) }),
      { maxLength: 40 }
    ),
    stacked: fc.integer({ min: 0, max: 16 }),
    lodge: fc.record({ dx: fc.integer({ min: -4000, max: 4000 }), dy: fc.integer({ min: -4000, max: 4000 }) }),
    bridges: fc.array(
      fc.record({
        x: fc.integer({ min: 8, max: 15 }),
        y: fc.integer({ min: 8, max: 15 }),
        horizontal: fc.boolean(),
        length: fc.integer({ min: 1, max: 3 }),
        cost: fc.integer({ min: 2, max: 5 }),
      }),
      { maxLength: 3 }
    ),
    startOnAnchor: fc.boolean(),
    border: fc.boolean(),
  })
  .map((spec) => {
    const grid = Array.from({ length: SIDE }, () => new Array<string>(SIDE).fill('.'));
    const glyph = ['.', '=', '~', 'T', 'R'];
    if (spec.border) {
      for (let i = 0; i < SIDE; i += 1) {
        grid[0]![i] = 'T';
        grid[SIDE - 1]![i] = 'T';
        grid[i]![0] = 'T';
        grid[i]![SIDE - 1] = 'T';
      }
    }
    for (const { x, y, tile } of spec.obstacles) grid[y]![x] = glyph[tile]!;
    const bridges: BridgeSpec[] = spec.bridges.map((b, i) => {
      const cells: number[] = [];
      for (let k = 0; k < b.length; k += 1) {
        const [x, y] = b.horizontal ? [b.x + k, b.y] : [b.x, b.y + k];
        grid[y]![x] = '~';
        cells.push(cell(x, y));
      }
      const anchors = b.horizontal
        ? [center(b.x - 1, b.y), center(b.x + b.length, b.y)]
        : [center(b.x, b.y - 1), center(b.x, b.y + b.length)];
      return { id: `bridge-${i}`, cost: b.cost, cells, anchors };
    });
    const start: Position =
      spec.startOnAnchor && bridges.length > 0 ? bridges[0]!.anchors[0]! : center(12, 12);
    // The start tile is always walkable, so the start is legal.
    grid[Math.floor(start.positionY / TILE)]![Math.floor(start.positionX / TILE)] = '.';
    const at = (dx: number, dy: number): Position => ({
      positionX: clampUnits(start.positionX + dx),
      positionY: clampUnits(start.positionY + dy),
    });
    const logs: LogSpec[] = [
      ...Array.from({ length: spec.stacked }, (_, i) => ({ id: `stack-${i}`, ...start })),
      ...spec.scattered.map(({ dx, dy }, i) => ({ id: `log-${i}`, ...at(dx, dy) })),
    ];
    return makeManifest({
      rows: grid.map((row) => row.join('')),
      start,
      lodge: at(spec.lodge.dx, spec.lodge.dy),
      logs,
      bridges,
    });
  });

/** Counts what the generated runs exercised, so a weak generator fails loudly. */
type Tally = Record<string, number>;
const tally = (): Tally => ({ ticks: 0 });
const count = (into: Tally, key: string, by = 1): void => {
  into[key] = (into[key] ?? 0) + by;
};

/** Plays every tick, asserting all invariants against the previous state. */
const playChecked = (manifest: DailyManifest, frames: readonly InputSample[], seen: Tally): string => {
  const game = createGame(manifest);
  assert.deepEqual(checkInvariants(game), [], 'tick 0');
  for (let tick = 0; tick < TICKS; tick += 1) {
    const before = cloneGame(game).state;
    for (const event of stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null)) {
      count(seen, event.type === 'buildFail' ? `buildFail:${event.reason}` : event.type);
    }
    count(seen, 'ticks');
    const problems = checkInvariants(game, before);
    if (problems.length > 0) assert.fail(`after tick ${tick}: ${problems.join('; ')}`);
  }
  assert.equal(game.state.finished, true);
  return hashGameState(game.state);
};

const replayHash = (manifest: DailyManifest, frames: readonly InputSample[]): string => {
  const result = replayRun(manifest, frames);
  assert.ok(result.ok);
  return result.summary.finalStateHash;
};

describe('G15 random valid control sequences', () => {
  const m0 = loadM0();

  it('keep every invariant on every tick of the m0 map, and replay identically', () => {
    const seen = tally();
    fc.assert(
      fc.property(framesArb, (frames) => {
        const hash = playChecked(m0, frames, seen);
        assert.equal(replayHash(m0, frames), hash);
        assert.equal(replayHash(m0, frames), hash);
      }),
      { numRuns: 40 }
    );
    assert.ok(seen.ticks! >= 40 * TICKS, JSON.stringify(seen));
    for (const key of ['pickup', 'buildFail:MOVE_CLOSER', 'finished']) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });

  it('keep every invariant on every tick of random maps, and replay identically', () => {
    const seen = tally();
    fc.assert(
      fc.property(mapArb, framesArb, (manifest, frames) => {
        const hash = playChecked(manifest, frames, seen);
        assert.equal(replayHash(manifest, frames), hash);
        assert.equal(replayHash(manifest, frames), hash);
      }),
      { numRuns: 80 }
    );
    assert.ok(seen.ticks! >= 80 * TICKS, JSON.stringify(seen));
    const exercised = [
      'pickup',
      'capacityReached',
      'deposit',
      'buildStart',
      'bridgeOpen',
      'buildFail:MOVE_CLOSER',
    ];
    for (const key of exercised) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });

  it('give the same result when play is paused, cloned and resumed at any tick', () => {
    let resumed = 0;
    fc.assert(
      fc.property(mapArb, framesArb, fc.integer({ min: 0, max: TICKS }), (manifest, frames, split) => {
        resumed += 1;
        const game = createGame(manifest);
        for (let tick = 0; tick < split; tick += 1) stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null);
        const copy = cloneGame(game);
        for (const g of [game, copy]) {
          while (!g.state.finished) {
            const tick = g.state.tick;
            stepGame(g, tick % 3 === 0 ? frames[tick / 3]! : null);
          }
        }
        assert.equal(hashGameState(copy.state), hashGameState(game.state));
        assert.equal(hashGameState(game.state), replayHash(manifest, frames));
      }),
      { numRuns: 40 }
    );
    assert.equal(resumed, 40);
  });
});

describe('buildTarget predicts a build press', () => {
  it('names the bridge a press without moving would target, at every sample', () => {
    const seen = tally();
    fc.assert(
      fc.property(mapArb, framesArb, (manifest, frames) => {
        const game = createGame(manifest);
        while (!game.state.finished) {
          const tick = game.state.tick;
          // A press is predictable from between-tick state once a tick has run
          // at this position and no construction can finish on the press tick.
          if (tick > 0 && tick % 3 === 0 && game.state.construction === null) {
            const target = buildTarget(game);
            const events = stepGame(cloneGame(game), { sample: tick / 3, direction: IDLE, build: true });
            const outcome = events.find((event) => event.type === 'buildStart' || event.type === 'buildFail');
            // Step 4 runs before the press: logs still in reach (say, left over
            // after a full train was banked last tick) join the train first.
            const picked = ofType(events, 'pickup').length;
            const carried = game.state.carried.length + picked;
            if (picked > 0) count(seen, 'pickedBeforePress');
            if (target === null) {
              count(seen, 'moveCloser');
              assert.deepEqual(outcome, { type: 'buildFail', tick, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 });
            } else if (carried >= target.cost) {
              count(seen, 'start');
              assert.deepEqual(outcome, { type: 'buildStart', tick, bridgeId: target.bridgeId, cost: target.cost });
              if (picked === 0) assert.equal(target.affordable, true);
            } else {
              count(seen, 'needLogs');
              assert.deepEqual(outcome, {
                type: 'buildFail',
                tick,
                reason: 'NEED_LOGS',
                bridgeId: target.bridgeId,
                need: target.cost - carried,
              });
              assert.equal(target.affordable, false);
            }
          }
          stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null);
        }
      }),
      { numRuns: 60 }
    );
    for (const key of ['moveCloser', 'start', 'needLogs']) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });
});

describe('replayRun on untrusted transcripts', () => {
  const m0 = loadM0();

  it('answers arbitrary junk with INPUT_INVALID and never throws', () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.array(fc.anything(), { maxLength: 700 })), (junk) => {
        const result = replayRun(m0, junk as InputSample[]);
        assert.equal(result.ok, false);
        assert.ok(!result.ok && result.reason === 'INPUT_INVALID');
      }),
      { numRuns: 200 }
    );
  });

  it('rejects a valid transcript with any single sample corrupted', () => {
    const corruption = fc.oneof(
      fc.record({ sample: fc.integer({ min: -2, max: 700 }), direction: fc.integer({ min: 0, max: 256 }), build: fc.boolean() }),
      fc.record({ sample: fc.constant(-1), direction: fc.anything(), build: fc.anything() }),
      fc.record({ sample: fc.constant(-1), direction: fc.oneof(fc.integer({ min: 257 }), fc.integer({ max: -1 }), fc.double()), build: fc.boolean() }),
      fc.record({ sample: fc.constant(-1), direction: fc.integer({ min: 0, max: 256 }), build: fc.anything().filter((v) => typeof v !== 'boolean') })
    );
    fc.assert(
      fc.property(framesArb, fc.integer({ min: 0, max: SAMPLES - 1 }), corruption, (frames, index, bad) => {
        const sample = bad.sample === -1 ? index : bad.sample;
        const frame = { sample, direction: bad.direction, build: bad.build };
        const valid =
          sample === index &&
          Number.isInteger(frame.direction) &&
          (frame.direction as number) >= 0 &&
          (frame.direction as number) <= IDLE &&
          typeof frame.build === 'boolean';
        const tampered: unknown[] = [...frames];
        tampered[index] = frame;
        const result = replayRun(m0, tampered as InputSample[]);
        assert.equal(result.ok, valid);
        if (!result.ok) assert.equal(result.reason, 'INPUT_INVALID');
      }),
      { numRuns: 200 }
    );
  });
});
