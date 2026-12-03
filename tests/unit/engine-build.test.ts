/**
 * G06-G10: bridge building. Failure without spending, LIFO spending, the
 * one-shot build flag, the 15-tick construction lock (D-008: a build on tick
 * t locks ticks t+1..t+15 and opens on t+15), walkability of exactly the
 * built bridge's cells, and construction cut off by the end of the round.
 * Also the HUD helper buildTarget, which must agree with a build press.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GameEvent } from '../../src/shared/contracts/engine.ts';
import type { BridgeSpec } from '../../src/shared/contracts/manifest.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import {
  buildTarget,
  checkInvariants,
  createGame,
  replayRun,
  stepGame,
} from '../../src/shared/game/index.ts';
import { Script, advance, advanceTo, at, cell, center, log, makeManifest, ofType } from '../fixtures/replays/support.ts';

// A river in columns 8-9 from top to bottom, two bridges across it.
const riverRows = Array.from({ length: 24 }, () => '........~~');
const bridgeA: BridgeSpec = {
  id: 'bridge-a',
  cost: 3,
  cells: [cell(8, 5), cell(9, 5)],
  anchors: [center(7, 5), center(10, 5)],
};
const bridgeB: BridgeSpec = {
  id: 'bridge-b',
  cost: 2,
  cells: [cell(8, 12), cell(9, 12)],
  anchors: [center(7, 12), center(10, 12)],
};
const ANCHOR_A = center(7, 5); // (7680, 5632)

const river = (start: ReturnType<typeof center>, logCount: number) =>
  makeManifest({
    rows: riverRows,
    start,
    lodge: center(3, 8),
    bridges: [bridgeA, bridgeB],
    logs: Array.from({ length: logCount }, (_, i) => log(`log-0${i + 1}`, start)),
  });

describe('G06 a build press that cannot succeed', () => {
  it('fails with MOVE_CLOSER away from every anchor and spends nothing', () => {
    const game = createGame(river(center(3, 3), 5));
    const events = advance(game, new Script().idle().build().done(), 6);
    assert.deepEqual(ofType(events, 'buildFail'), [
      { type: 'buildFail', tick: 3, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 },
    ]);
    assert.equal(game.state.carried.length, 5);
    assert.deepEqual(game.state.spent, []);
    assert.deepEqual(game.state.bridges, { 'bridge-a': 'CLOSED', 'bridge-b': 'CLOSED' });
    assert.equal(game.state.construction, null);
  });

  it('fails with NEED_LOGS and the shortfall when the train is too short', () => {
    const one = createGame(river(ANCHOR_A, 1));
    assert.deepEqual(advance(one, new Script().build().done(), 1), [
      { type: 'pickup', tick: 0, logId: 'log-01', carried: 1 },
      { type: 'buildFail', tick: 0, reason: 'NEED_LOGS', bridgeId: 'bridge-a', need: 2 },
    ]);
    assert.deepEqual(one.state.carried, ['log-01']);
    assert.deepEqual(one.state.spent, []);
    assert.equal(one.state.bridges['bridge-a'], 'CLOSED');

    const none = createGame(makeManifest({ rows: riverRows, start: ANCHOR_A, bridges: [bridgeA] }));
    assert.deepEqual(advance(none, new Script().build().done(), 1), [
      { type: 'buildFail', tick: 0, reason: 'NEED_LOGS', bridgeId: 'bridge-a', need: 3 },
    ]);
  });

  it('fails with MOVE_CLOSER on a map without bridges', () => {
    const game = createGame(makeManifest({ start: center(5, 5), logs: [log('log-a', center(5, 5))] }));
    assert.deepEqual(ofType(advance(game, new Script().build().done(), 1), 'buildFail'), [
      { type: 'buildFail', tick: 0, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 },
    ]);
  });

  it('treats the 1,024 activation distance as inclusive', () => {
    const reach = createGame(river(at(7680 - 1024, 5632), 5));
    assert.equal(ofType(advance(reach, new Script().build().done(), 1), 'buildStart').length, 1);
    const short = createGame(river(at(7680 - 1025, 5632), 5));
    assert.deepEqual(ofType(advance(short, new Script().build().done(), 1), 'buildFail')[0]?.reason, 'MOVE_CLOSER');
  });
});

describe('G07 starting a cost-3 bridge with five logs', () => {
  it('spends the last three carried, keeps two, and awards no points', () => {
    const game = createGame(river(ANCHOR_A, 5));
    const events = advance(game, new Script().build().done(), 1);
    assert.deepEqual(events.slice(-1), [{ type: 'buildStart', tick: 0, bridgeId: 'bridge-a', cost: 3 }]);
    assert.deepEqual(game.state.carried, ['log-01', 'log-02']);
    assert.deepEqual(game.state.spent, ['log-03', 'log-04', 'log-05']);
    assert.equal(game.state.score, 0);
    assert.deepEqual(game.state.banked, []);
    assert.equal(game.state.bridges['bridge-a'], 'BUILDING');
    assert.deepEqual(game.state.construction, { bridgeId: 'bridge-a', ticksLeft: 15 });
    assert.equal(game.state.metrics.buildsStarted, 1);
    assert.equal(game.state.metrics.bridgesBuilt, 0);
    assert.deepEqual(checkInvariants(game), []);
  });
});

describe('G08 holding or repeating build during construction', () => {
  it('charges once, locks movement for exactly ticks 1-15 and opens on tick 15', () => {
    const game = createGame(river(ANCHOR_A, 5));
    // Build on sample 0, then hold east with the build flag on every sample.
    const frames = new Script().build().move(Compass.E, 20, true).done();
    const lock: GameEvent[] = [];
    for (let tick = 0; tick <= 15; tick += 1) {
      lock.push(...advance(game, frames, 1));
      assert.equal(game.state.playerX, 7680, `no movement through tick ${tick}`);
      assert.equal(game.state.spent.length, 3);
    }
    assert.deepEqual(
      lock.filter((event) => event.type !== 'pickup'),
      [
        { type: 'buildStart', tick: 0, bridgeId: 'bridge-a', cost: 3 },
        // Presses on ticks 3, 6, 9 and 12 are ignored while constructing.
        { type: 'bridgeOpen', tick: 15, bridgeId: 'bridge-a' },
        // Tick 15's press is a new one-shot request; the only bridge in reach is OPEN.
        { type: 'buildFail', tick: 15, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 },
      ]
    );
    assert.equal(game.state.construction, null);
    assert.equal(game.state.bridges['bridge-a'], 'OPEN');
    advance(game, frames, 1);
    assert.equal(game.state.playerX, 7680 + 128, 'moves again on tick 16');
    advance(game, frames, 100);
    assert.equal(game.state.spent.length, 3);
    assert.equal(game.state.metrics.buildsStarted, 1);
    assert.equal(game.state.metrics.bridgesBuilt, 1);
    assert.deepEqual(checkInvariants(game), []);
  });

  it('treats the build flag as a one-shot on the sample tick only', () => {
    // The direction is held for ticks 0-2, but the press happens on tick 0 alone.
    const game = createGame(river(center(3, 3), 5));
    const events = advance(game, new Script().move(Compass.E, 1, true).done(), 3);
    assert.deepEqual(ofType(events, 'buildFail'), [
      { type: 'buildFail', tick: 0, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 },
    ]);
    assert.equal(game.state.playerX, 3584 + 3 * 128);
  });

  it('starts the lock after the move made on the build tick itself', () => {
    const game = createGame(river(at(7680 - 128 * 3, 5632), 5));
    const events = advance(game, new Script().move(Compass.E, 1, true).done(), 3);
    assert.deepEqual(ofType(events, 'buildStart'), [{ type: 'buildStart', tick: 0, bridgeId: 'bridge-a', cost: 3 }]);
    assert.equal(game.state.playerX, 7680 - 128 * 2, 'moved on tick 0, then locked');
  });
});

describe('G09 crossing a completed bridge', () => {
  it('makes exactly that bridge walkable', () => {
    const game = createGame(river(ANCHOR_A, 3));
    const frames = new Script()
      .build() // tick 0
      .idle(4) // locked until tick 15
      .move(Compass.E, 4) // ticks 15-26: onto the bridge at x = 7680 + 11 * 128
      .move(Compass.N, 1)
      .move(Compass.S, 2)
      .move(Compass.E, 6)
      .done();
    advanceTo(game, frames, 15);
    assert.deepEqual(
      [cell(8, 5), cell(9, 5), cell(8, 12), cell(9, 12), cell(8, 4), cell(9, 6)].map((i) => game.context.blocked[i]),
      [1, 1, 1, 1, 1, 1]
    );
    advance(game, frames, 1);
    assert.deepEqual(
      [cell(8, 5), cell(9, 5), cell(8, 12), cell(9, 12), cell(8, 4), cell(9, 6)].map((i) => game.context.blocked[i]),
      [0, 0, 1, 1, 1, 1]
    );
    advanceTo(game, frames, 27);
    assert.deepEqual([game.state.playerX, game.state.playerY], [7680 + 11 * 128, 5632]);
    advanceTo(game, frames, 30);
    assert.equal(game.state.playerY, 5 * 1024 + 287, 'water north of the bridge still blocks');
    advanceTo(game, frames, 36);
    assert.equal(game.state.playerY, 6 * 1024 - 287, 'water south of the bridge still blocks');
    advanceTo(game, frames, 54);
    assert.ok(game.state.playerX - 287 >= 10 * 1024, 'reached the far bank');
    assert.deepEqual(checkInvariants(game), []);
  });

  it('keeps every other bridge blocked', () => {
    const game = createGame(river(ANCHOR_A, 3));
    // Open bridge-a, then walk down the west bank to row 12 (tick 15 is still
    // locked, so 19 samples give 56 moves: y = 12,800) and try bridge-b's cells.
    const frames = new Script().build().idle(4).move(Compass.S, 19).move(Compass.E, 10).done();
    advance(game, frames, 1800);
    assert.equal(game.state.bridges['bridge-a'], 'OPEN');
    assert.equal(game.state.bridges['bridge-b'], 'CLOSED');
    assert.deepEqual([game.state.playerX, game.state.playerY], [8 * 1024 - 287, 12800]);
  });
});

describe('G10 the round ends during construction', () => {
  it('keeps the materials spent and the incomplete bridge closed to walking', () => {
    const manifest = river(ANCHOR_A, 5);
    const frames = new Script().until(597).build(Compass.E).move(Compass.E, 2).done();
    const game = createGame(manifest);
    const events = advance(game, frames, 1800);
    assert.deepEqual(ofType(events, 'buildStart'), [{ type: 'buildStart', tick: 1791, bridgeId: 'bridge-a', cost: 3 }]);
    assert.deepEqual(ofType(events, 'bridgeOpen'), []);
    assert.equal(game.state.finished, true);
    assert.equal(game.state.bridges['bridge-a'], 'BUILDING');
    assert.deepEqual(game.state.construction, { bridgeId: 'bridge-a', ticksLeft: 15 - 8 });
    assert.deepEqual(game.state.spent, ['log-03', 'log-04', 'log-05']);
    assert.deepEqual(game.state.carried, ['log-01', 'log-02']);
    assert.equal(game.state.playerX, 7680 + 128, 'moved on tick 1791 only');
    assert.equal(game.context.blocked[cell(8, 5)], 1);
    assert.deepEqual(stepGame(game, null), []);
    assert.deepEqual(checkInvariants(game), []);
    const replay = replayRun(manifest, frames);
    assert.ok(replay.ok);
    assert.equal(replay.summary.spentLogs, 3);
    assert.equal(replay.summary.bridgesBuilt, 0);
    assert.equal(replay.summary.score, 0);
  });

  it('opens a bridge started on sample 594 but not one started on 595', () => {
    const outcome = (sample: number) => {
      const game = createGame(river(ANCHOR_A, 5));
      const events = advance(game, new Script().until(sample).build().done(), 1800);
      return { events, state: game.state };
    };
    const early = outcome(594); // tick 1782: opens on 1797
    assert.deepEqual(ofType(early.events, 'bridgeOpen'), [{ type: 'bridgeOpen', tick: 1797, bridgeId: 'bridge-a' }]);
    assert.equal(early.state.metrics.bridgesBuilt, 1);
    const late = outcome(595); // tick 1785: would open on 1800
    assert.deepEqual(ofType(late.events, 'bridgeOpen'), []);
    assert.deepEqual(late.state.construction, { bridgeId: 'bridge-a', ticksLeft: 1 });
  });
});

describe('buildTarget for the HUD', () => {
  it('is null away from anchors and reports cost and affordability near one', () => {
    assert.equal(buildTarget(createGame(river(center(3, 3), 5))), null);
    const short = createGame(river(ANCHOR_A, 1));
    assert.deepEqual(buildTarget(short), { bridgeId: 'bridge-a', cost: 3, affordable: false });
    const ready = createGame(river(ANCHOR_A, 3));
    advance(ready, new Script().done(), 1);
    assert.deepEqual(buildTarget(ready), { bridgeId: 'bridge-a', cost: 3, affordable: true });
  });

  it('is null while constructing and once finished', () => {
    const game = createGame(river(ANCHOR_A, 5));
    const frames = new Script().build().done();
    advance(game, frames, 1);
    assert.equal(buildTarget(game), null);
    advance(game, frames, 1799);
    assert.equal(buildTarget(game), null);
  });

  it('breaks ties by bridge ID and otherwise prefers the nearest anchor, like a press', () => {
    const rows = Array.from({ length: 24 }, () => '........~~');
    const bridges: BridgeSpec[] = [
      { id: 'bridge-y', cost: 2, cells: [cell(8, 5), cell(9, 5)], anchors: [center(7, 5), center(10, 5)] },
      { id: 'bridge-x', cost: 4, cells: [cell(8, 6), cell(9, 6)], anchors: [center(7, 6), center(10, 6)] },
    ];
    const pressAt = (y: number) => {
      const start = at(7680, y);
      const game = createGame(
        makeManifest({ rows, start, bridges, logs: ['log-a', 'log-b', 'log-c', 'log-d'].map((id) => log(id, start)) })
      );
      advance(game, new Script().idle().build().done(), 3);
      const target = buildTarget(game);
      const started = ofType(advance(game, new Script().idle().build().done(), 1), 'buildStart')[0];
      return { target, started: started?.bridgeId };
    };
    // Equidistant (512 each): the lower ID wins even though it is listed second.
    assert.deepEqual(pressAt(6144), { target: { bridgeId: 'bridge-x', cost: 4, affordable: true }, started: 'bridge-x' });
    // 468 from bridge-y's anchor and 556 from bridge-x's: nearest wins.
    assert.deepEqual(pressAt(6100), { target: { bridgeId: 'bridge-y', cost: 2, affordable: true }, started: 'bridge-y' });
  });
});
