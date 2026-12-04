/**
 * bb-live-1 properties: random inputs (including missing samples) for 2-8
 * slots, on the m0 fixture and on random maps, keep every live invariant
 * after every tick; replaying the same inputs twice gives the same hash,
 * equal to incremental play; a clone taken at any tick finishes the same;
 * and replayLiveMatch answers malformed transcripts with INPUT_INVALID.
 * Each property also asserts what it exercised, so a weak generator fails.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { LiveGame } from '../../src/shared/contracts/live.ts';
import type { BridgeSpec, DailyManifest, LogSpec, Position } from '../../src/shared/contracts/manifest.ts';
import {
  checkLiveInvariants,
  cloneLiveGame,
  createLiveGame,
  hashLiveState,
  liveBuildTarget,
  replayLiveMatch,
  stepLiveGame,
} from '../../src/shared/game/live/index.ts';
import { IDLE, SAMPLES, SIDE, TICKS, TILE, cell, center, loadM0, makeManifest } from '../fixtures/replays/support.ts';

type Frames = (InputSample | null)[][];

/** One slot: runs of a held direction (or missing input), build never, first or held. */
const slotArb: fc.Arbitrary<(InputSample | null)[]> = fc
  .array(
    fc.record({
      direction: fc.oneof(
        { weight: 1, arbitrary: fc.constant(IDLE) },
        { weight: 1, arbitrary: fc.constant(-1) }, // no input arrived
        { weight: 6, arbitrary: fc.integer({ min: 0, max: 255 }) }
      ),
      length: fc.integer({ min: 1, max: 30 }),
      build: fc.constantFrom('none', 'none', 'first', 'held'),
    }),
    { minLength: 1, maxLength: 100 }
  )
  .map((runs) => {
    const frames: (InputSample | null)[] = [];
    for (const run of runs) {
      for (let i = 0; i < run.length && frames.length < SAMPLES; i += 1) {
        const build = run.build === 'held' || (run.build === 'first' && i === 0);
        frames.push(run.direction === -1 ? null : { sample: frames.length, direction: run.direction, build });
      }
    }
    while (frames.length < SAMPLES) frames.push(null);
    return frames;
  });

const matchArb = (min: number, max: number): fc.Arbitrary<Frames> => fc.array(slotArb, { minLength: min, maxLength: max });

const clampUnits = (value: number): number => Math.max(0, Math.min(SIDE * TILE - 1, value));

/** Random maps round an open 5x5 clearing at (12, 12): obstacles, log stacks, bridges, a lodge anywhere nearby. */
const mapArb: fc.Arbitrary<DailyManifest> = fc
  .record({
    obstacles: fc.array(
      fc.record({ x: fc.integer({ min: 2, max: 21 }), y: fc.integer({ min: 2, max: 21 }), tile: fc.constantFrom(2, 3, 4) }),
      { maxLength: 60 }
    ),
    stacks: fc.array(
      fc.record({ dx: fc.integer({ min: -3, max: 3 }), dy: fc.integer({ min: -3, max: 3 }), count: fc.integer({ min: 1, max: 6 }) }),
      { maxLength: 10 }
    ),
    scattered: fc.array(fc.record({ dx: fc.integer({ min: -7000, max: 7000 }), dy: fc.integer({ min: -7000, max: 7000 }) }), {
      maxLength: 25,
    }),
    lodge: fc.record({ dx: fc.integer({ min: -6000, max: 6000 }), dy: fc.integer({ min: -6000, max: 6000 }) }),
    bigStack: fc.integer({ min: 0, max: 14 }),
    bridges: fc.array(
      fc.record({
        x: fc.integer({ min: 10, max: 14 }),
        y: fc.integer({ min: 10, max: 14 }),
        heading: fc.constantFrom([1, 0], [0, 1], [-1, 0], [0, -1]),
        length: fc.integer({ min: 1, max: 3 }),
        cost: fc.integer({ min: 2, max: 5 }),
      }),
      { maxLength: 3 }
    ),
  })
  .map((spec) => {
    const grid = Array.from({ length: SIDE }, () => new Array<string>(SIDE).fill('.'));
    const glyph = ['.', '=', '~', 'T', 'R'];
    for (const { x, y, tile } of spec.obstacles) grid[y]![x] = glyph[tile]!;
    // The clearing keeps the spawns legal and reachable.
    for (let y = 10; y <= 14; y += 1) for (let x = 10; x <= 14; x += 1) grid[y]![x] = '.';
    // Bridges start from an anchor inside the clearing, with logs to pay for them there.
    const bridgeLogs: LogSpec[] = [];
    const bridges: BridgeSpec[] = spec.bridges.map((b, i) => {
      const [hx, hy] = b.heading as [number, number];
      const cells: number[] = [];
      for (let k = 1; k <= b.length; k += 1) {
        grid[b.y + hy * k]![b.x + hx * k] = '~';
        cells.push(cell(b.x + hx * k, b.y + hy * k));
      }
      const far = b.length + 1;
      for (let j = 0; j <= b.cost; j += 1) bridgeLogs.push({ id: `anchor-${i}-${j}`, ...center(b.x, b.y) });
      return { id: `bridge-${i}`, cost: b.cost, cells, anchors: [center(b.x, b.y), center(b.x + hx * far, b.y + hy * far)] };
    });
    grid[12]![12] = '.';
    const start = center(12, 12);
    const at = (dx: number, dy: number): Position => ({
      positionX: clampUnits(start.positionX + dx),
      positionY: clampUnits(start.positionY + dy),
    });
    const logs: LogSpec[] = [
      ...Array.from({ length: spec.bigStack }, (_, i) => ({ id: `big-${i}`, ...start })),
      ...bridgeLogs,
      ...spec.stacks.flatMap(({ dx, dy, count }, s) =>
        Array.from({ length: count }, (_, i) => ({ id: `stack-${s}-${i}`, ...center(12 + dx, 12 + dy) }))
      ),
      ...spec.scattered.map(({ dx, dy }, i) => ({ id: `log-${i}`, ...at(dx, dy) })),
    ];
    return makeManifest({
      rows: grid.map((row) => row.join('')),
      start,
      lodge: at(spec.lodge.dx, spec.lodge.dy),
      logs: logs.length > 0 ? logs : [{ id: 'log-only', ...at(3000, 0) }],
      bridges,
    });
  });

type Tally = Record<string, number>;

/** Plays every tick with invariants checked against the previous state; returns the final hash. */
const playChecked = (manifest: DailyManifest, frames: Frames, seen: Tally): string => {
  const game = createLiveGame(manifest, frames.length);
  assert.deepEqual(checkLiveInvariants(game), [], 'tick 0');
  for (let tick = 0; tick < TICKS; tick += 1) {
    const before = cloneLiveGame(game).state;
    const samples = frames.map((slot) => (tick % 3 === 0 ? slot[tick / 3]! : null));
    for (const event of stepLiveGame(game, samples)) seen[event.type] = (seen[event.type] ?? 0) + 1;
    seen.ticks = (seen.ticks ?? 0) + 1;
    const problems = checkLiveInvariants(game, before);
    if (problems.length > 0) assert.fail(`after tick ${tick}: ${problems.join('; ')}`);
  }
  return hashLiveState(game.state);
};

const replayHash = (manifest: DailyManifest, frames: Frames): string => {
  const result = replayLiveMatch(manifest, frames);
  assert.ok(result.ok, result.ok ? '' : result.message);
  return result.finalStateHash;
};

describe('live random play keeps every invariant', () => {
  const m0 = loadM0();

  it('on the m0 map with 2-8 players, replaying identically twice', () => {
    const seen: Tally = {};
    fc.assert(
      fc.property(matchArb(2, 8), (frames) => {
        const hash = playChecked(m0, frames, seen);
        assert.equal(replayHash(m0, frames), hash);
        assert.equal(replayHash(m0, frames), hash);
      }),
      { numRuns: 25 }
    );
    for (const key of ['pickup', 'bump', 'buildFail', 'finished']) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });

  it('on random maps with 2-8 players, replaying identically twice', () => {
    const seen: Tally = {};
    fc.assert(
      fc.property(mapArb, matchArb(2, 8), (manifest, frames) => {
        const hash = playChecked(manifest, frames, seen);
        assert.equal(replayHash(manifest, frames), hash);
        assert.equal(replayHash(manifest, frames), hash);
      }),
      { numRuns: 40 }
    );
    for (const key of ['pickup', 'capacityReached', 'deposit', 'bump', 'scatter', 'buildStart', 'bridgeOpen']) {
      assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
    }
  });

  it('finishes the same from a clone taken at any tick', () => {
    let runs = 0;
    fc.assert(
      fc.property(mapArb, matchArb(2, 8), fc.integer({ min: 0, max: TICKS }), (manifest, frames, split) => {
        runs += 1;
        const play = (game: LiveGame, until: number): void => {
          while (game.state.tick < until) {
            const tick = game.state.tick;
            stepLiveGame(game, frames.map((slot) => (tick % 3 === 0 ? slot[tick / 3]! : null)));
          }
        };
        const game = createLiveGame(manifest, frames.length);
        play(game, split);
        const copy = cloneLiveGame(game);
        play(copy, TICKS);
        play(game, TICKS);
        assert.equal(hashLiveState(copy.state), hashLiveState(game.state));
        assert.equal(hashLiveState(game.state), replayHash(manifest, frames));
      }),
      { numRuns: 30 }
    );
    assert.equal(runs, 30);
  });
});

describe('liveBuildTarget predicts a build press', () => {
  it('matches what an idle press does, for every slot at every sample', () => {
    // Others stand still and do not press, so only the documented lag can
    // differ: a bump or a pickup on the press tick, or a bridge opening then.
    const seen: Tally = {};
    fc.assert(
      fc.property(mapArb, matchArb(2, 8), (manifest, frames) => {
        const game = createLiveGame(manifest, frames.length);
        while (!game.state.finished) {
          const tick = game.state.tick;
          if (tick > 0 && tick % 3 === 0) {
            for (let slot = 0; slot < frames.length; slot += 1) {
              const target = liveBuildTarget(game, slot);
              if (target?.status === 'BUILDING' && target.ticksLeft === 1) continue; // opens before the press
              const samples = frames.map((_, s) => ({ sample: tick / 3, direction: IDLE, build: s === slot }));
              const events = stepLiveGame(cloneLiveGame(game), samples);
              if (events.some((e) => e.type === 'bump' || e.type === 'bridgeOpen' || (e.type === 'pickup' && e.slot === slot))) {
                continue;
              }
              const outcome = events.find((e) => (e.type === 'buildStart' || e.type === 'buildFail') && e.slot === slot);
              const status = target === null ? 'none' : target.status === 'AVAILABLE' && !target.affordable ? 'short' : target.status;
              seen[status] = (seen[status] ?? 0) + 1;
              if (target === null) {
                assert.deepEqual(outcome, { type: 'buildFail', tick, slot, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 });
              } else if (target.status === 'BUILDING') {
                assert.equal(outcome, undefined, 'a press while building is ignored');
              } else if (target.status === 'TAKEN') {
                assert.deepEqual(outcome, { type: 'buildFail', tick, slot, reason: 'TAKEN', bridgeId: target.bridgeId, need: 0 });
              } else if (target.affordable) {
                assert.deepEqual(outcome, { type: 'buildStart', tick, slot, bridgeId: target.bridgeId, cost: target.cost });
              } else {
                assert.deepEqual(outcome, { type: 'buildFail', tick, slot, reason: 'NEED_LOGS', bridgeId: target.bridgeId, need: target.need });
              }
            }
          }
          stepLiveGame(game, frames.map((slot) => (tick % 3 === 0 ? slot[tick / 3]! : null)));
        }
      }),
      { numRuns: 25 }
    );
    for (const key of ['none', 'AVAILABLE', 'short', 'BUILDING']) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });
});

describe('replayLiveMatch on untrusted inputs', () => {
  const m0 = loadM0();

  it('answers arbitrary junk with INPUT_INVALID and never throws', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), fc.array(fc.anything(), { maxLength: 10 }), fc.array(fc.array(fc.anything(), { maxLength: 610 }), { maxLength: 9 })),
        (junk) => {
          const result = replayLiveMatch(m0, junk as Frames);
          assert.ok(!result.ok && result.reason === 'INPUT_INVALID');
        }
      ),
      { numRuns: 200 }
    );
  });

  it('rejects a valid match with any single entry corrupted', () => {
    const corruption = fc.oneof(
      fc.record({ sample: fc.integer({ min: -2, max: 700 }), direction: fc.integer({ min: 0, max: 256 }), build: fc.boolean() }),
      fc.record({ sample: fc.constant(-1), direction: fc.anything(), build: fc.anything() }),
      fc.constantFrom(undefined, 0, 'x', [], true)
    );
    fc.assert(
      fc.property(matchArb(1, 8), fc.nat(), fc.integer({ min: 0, max: SAMPLES - 1 }), corruption, (frames, pick, index, bad) => {
        const slot = pick % frames.length;
        const entry = typeof bad === 'object' && bad !== null && !Array.isArray(bad)
          ? { ...bad, sample: bad.sample === -1 ? index : bad.sample }
          : bad;
        const valid =
          typeof entry === 'object' &&
          entry !== null &&
          !Array.isArray(entry) &&
          entry.sample === index &&
          Number.isInteger(entry.direction) &&
          (entry.direction as number) >= 0 &&
          (entry.direction as number) <= IDLE &&
          typeof entry.build === 'boolean';
        const tampered: unknown[][] = frames.map((list) => [...list]);
        tampered[slot]![index] = entry;
        const result = replayLiveMatch(m0, tampered as Frames);
        assert.equal(result.ok, valid);
        if (!result.ok) assert.equal(result.reason, 'INPUT_INVALID');
      }),
      { numRuns: 150 }
    );
  });
});
