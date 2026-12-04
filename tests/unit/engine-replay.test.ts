/**
 * G12 (Node half): stepping tick by tick, or in renderer-sized batches at
 * 30, 60 and 120 FPS or with jittery frame times, yields the same events,
 * summary and final state hash as replayRun. G14: long neutral intervals and
 * hidden-page fast-forwards keep the clock running and grant no extra time.
 * Also a replay-time guard (CPU time) against the spec's p95 < 200 ms target.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BridgeSpec } from '../../src/shared/contracts/manifest.ts';
import type { GameEvent, InputSample, RunSummary } from '../../src/shared/contracts/engine.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import {
  checkInvariants,
  createGame,
  hashGameState,
  replayRun,
  stepGame,
  summarizeRun,
} from '../../src/shared/game/index.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import {
  Script,
  TICKS,
  advance,
  advanceTo,
  busyScript,
  cell,
  center,
  loadM0,
  log,
  makeManifest,
  ofType,
} from '../fixtures/replays/support.ts';

type Played = { events: GameEvent[]; summary: RunSummary };

const perTick = (manifest: DailyManifest, frames: readonly InputSample[]): Played => {
  const game = createGame(manifest);
  const events = advance(game, frames, TICKS);
  return { events, summary: summarizeRun(game) };
};

/**
 * Drives the engine like a renderer: on each frame, step every tick that is
 * due by the elapsed time (ticks due = floor(elapsedMs * 30 / 1000)).
 */
const rendered = (manifest: DailyManifest, frames: readonly InputSample[], frameMs: () => number): Played => {
  const game = createGame(manifest);
  const events: GameEvent[] = [];
  let elapsed = 0;
  while (!game.state.finished) {
    elapsed += frameMs();
    const due = Math.min(TICKS, Math.floor((elapsed * 30) / 1000));
    events.push(...advanceTo(game, frames, due));
  }
  return { events, summary: summarizeRun(game) };
};

const fixedFps = (fps: number) => () => 1000 / fps;
const jitter = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return 4 + (state % 60); // 4-63 ms frames, including long stalls
  };
};

const river: BridgeSpec = { id: 'bridge-a', cost: 3, cells: [cell(8, 5), cell(9, 5)], anchors: [center(7, 5), center(10, 5)] };
const riverMap = makeManifest({
  rows: Array.from({ length: 24 }, () => '........~~'),
  start: center(7, 5),
  lodge: center(3, 8),
  bridges: [river],
  logs: [
    ...['log-01', 'log-02', 'log-03', 'log-04', 'log-05'].map((id) => log(id, center(7, 5))),
    ...['log-06', 'log-07'].map((id) => log(id, center(14, 5))),
  ],
});

const scripts: [string, DailyManifest, InputSample[]][] = [
  ['m0 busy seed 1', loadM0(), busyScript(1)],
  ['m0 busy seed 2', loadM0(), busyScript(2)],
  ['river busy seed 3', riverMap, busyScript(3)],
  [
    'river crossing',
    riverMap,
    new Script().build().idle(4).move(Compass.E, 20).move(Compass.W, 20).move(Compass.SW, 10).move(Compass.N, 3).done(),
  ],
];

describe('G12 incremental play matches replayRun (Node half)', () => {
  for (const [name, manifest, frames] of scripts) {
    it(`${name}: same summary, state and hash; events agree with the summary`, () => {
      const replay = replayRun(manifest, frames);
      assert.ok(replay.ok);
      const game = createGame(manifest);
      const events = advance(game, frames, TICKS);
      assert.deepEqual(summarizeRun(game), replay.summary);
      assert.deepEqual(game.state, replay.state);
      assert.equal(hashGameState(game.state), replay.summary.finalStateHash);

      const { summary } = replay;
      assert.equal(ofType(events, 'pickup').length, summary.pickups);
      assert.equal(ofType(events, 'deposit').length, summary.deposits);
      assert.equal(
        ofType(events, 'deposit').reduce((sum, event) => sum + event.count, 0),
        summary.score
      );
      assert.equal(ofType(events, 'bridgeOpen').length, summary.bridgesBuilt);
      assert.equal(
        ofType(events, 'buildStart').reduce((sum, event) => sum + event.cost, 0),
        summary.spentLogs
      );
      assert.deepEqual(events.at(-1), { type: 'finished', tick: TICKS - 1, score: summary.score });
      assert.equal(ofType(events, 'finished').length, 1);
      for (let i = 1; i < events.length; i += 1) {
        assert.ok(events[i - 1]!.tick <= events[i]!.tick, 'events are in tick order');
      }
    });

    it(`${name}: identical at 30, 60 and 120 FPS and with jittery frames`, () => {
      const reference = perTick(manifest, frames);
      for (const frameMs of [fixedFps(30), fixedFps(60), fixedFps(120), fixedFps(144), jitter(7), jitter(99)]) {
        assert.deepEqual(rendered(manifest, frames, frameMs), reference);
      }
    });
  }

  it('the scripts exercise pickups, deposits and a bridge', () => {
    const totals = scripts.map(([, manifest, frames]) => perTick(manifest, frames).summary);
    assert.ok(totals.some((summary) => summary.pickups > 0));
    assert.ok(totals.some((summary) => summary.deposits > 0));
    assert.ok(totals.some((summary) => summary.bridgesBuilt > 0));
  });
});

describe('G14 long neutral intervals and hidden pages', () => {
  it('keeps the clock running through 400 neutral samples and finishes on time', () => {
    // Visible play, then hidden samples 100-499 filled with neutral input, then play.
    const frames = new Script()
      .move(Compass.E, 2)
      .until(99)
      .build()
      .idle(400)
      .move(Compass.E, 30)
      .done();
    assert.ok(frames.slice(100, 500).every((frame) => frame.direction === 256 && !frame.build));

    // The client fast-forwards the hidden period in one batch on return.
    const game = createGame(riverMap);
    const visible = advanceTo(game, frames, 300);
    assert.equal(ofType(visible, 'buildStart').length, 1, 'build pressed on tick 297');
    const hidden = advanceTo(game, frames, 1500);
    assert.deepEqual(ofType(hidden, 'bridgeOpen'), [{ type: 'bridgeOpen', tick: 312, bridgeId: 'bridge-a' }]);
    assert.equal(game.state.tick, 1500, 'hidden time was spent, not paused');
    const rest = advanceTo(game, frames, 5000);
    assert.equal(game.state.tick, TICKS, 'stepping can never run past the round');
    assert.deepEqual(rest.at(-1)?.type, 'finished');
    assert.ok(game.state.playerX > 10 * 1024, 'crossed the bridge after returning');
    assert.deepEqual(checkInvariants(game), []);

    const replay = replayRun(riverMap, frames);
    assert.ok(replay.ok);
    assert.equal(replay.summary.finalStateHash, hashGameState(game.state));
  });

  it('a fully neutral run still ends after exactly 1,800 ticks with nothing changed', () => {
    const manifest = loadM0();
    const game = createGame(manifest);
    const start = { ...game.state, tick: 0 };
    let steps = 0;
    while (!game.state.finished) {
      stepGame(game, game.state.tick % 3 === 0 ? { sample: game.state.tick / 3, direction: 256, build: false } : null);
      steps += 1;
    }
    assert.equal(steps, TICKS);
    assert.deepEqual(
      { ...game.state, tick: 0, finished: false },
      { ...start, finished: false },
      'only the clock moved'
    );
  });
});

describe('replay performance', () => {
  it('replays a busy m0 run well under the 200 ms p95 target', () => {
    // CPU time, not wall time: the test runner runs files in parallel, so
    // wall time measures contention rather than the replay's cost.
    const manifest = loadM0();
    const frames = busyScript(11);
    const times: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const started = process.cpuUsage();
      assert.ok(replayRun(manifest, frames).ok);
      const used = process.cpuUsage(started);
      times.push((used.user + used.system) / 1000);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
    assert.ok(p95 < 200, `p95 ${p95.toFixed(2)} ms of CPU`);
  });
});
