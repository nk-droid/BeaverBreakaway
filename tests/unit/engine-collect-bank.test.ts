/**
 * G02-G05 and G11: collection order and capacity, no duplicate pickups,
 * one deposit per visit, and the deposit deadline on the last tick.
 * Pickup radius 717 and bank radius 1,126 are inclusive squared-distance
 * checks; every expected tick below is derived by hand from 128 units/tick.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Compass } from '../../src/shared/contracts/rules.ts';
import {
  checkInvariants,
  createGame,
  hashGameState,
  replayRun,
  stepGame,
} from '../../src/shared/game/index.ts';
import { Script, advance, advanceTo, at, center, log, makeManifest, ofType } from '../fixtures/replays/support.ts';

const ids = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`);

describe('G02 several logs qualify on the same tick with one free slot', () => {
  const start = center(3, 5); // (3584, 5632)
  const manifest = makeManifest({
    start,
    logs: [
      // Listed first and closer to the path, but pair-a has the lower ID.
      log('pair-b', at(3584 + 2000, 5632)),
      log('pair-a', at(3584 + 2000, 5632 + 300)),
      ...ids('start', 11).map((id) => log(id, start)),
    ],
  });
  const frames = new Script().idle().move(Compass.E, 10).done();

  it('picks exactly one, in stable ID order rather than by distance', () => {
    const game = createGame(manifest);
    const opening = advance(game, frames, 3);
    assert.deepEqual(
      ofType(opening, 'pickup').map((event) => [event.tick, event.logId, event.carried]),
      ids('start', 11).map((id, i) => [0, id, i + 1])
    );
    // Walking east from tick 3, both logs first come within 717 on the 11th move (tick 13).
    assert.deepEqual(advanceTo(game, frames, 13), []);
    assert.deepEqual(advance(game, frames, 1), [
      { type: 'pickup', tick: 13, logId: 'pair-a', carried: 12 },
      { type: 'capacityReached', tick: 13 },
    ]);
    assert.deepEqual(game.state.worldLogs, ['pair-b']);
    // Walking straight over pair-b while full leaves it on the map.
    assert.deepEqual(advanceTo(game, frames, 33), []);
    assert.ok(game.state.playerX > 3584 + 2000);
    assert.deepEqual(game.state.worldLogs, ['pair-b']);
    assert.deepEqual(checkInvariants(game), []);
  });
});

describe('G03 staying beside a collected log', () => {
  it('never picks the same log up twice', () => {
    const start = center(5, 5);
    const manifest = makeManifest({
      start,
      logs: [log('log-a', at(5632 + 300, 5632)), log('log-z', center(20, 5))],
    });
    const frames = new Script()
      .idle(50)
      .move(Compass.E, 2)
      .move(Compass.W, 4)
      .move(Compass.E, 2)
      .idle(100)
      .done();
    const game = createGame(manifest);
    const events = advance(game, frames, 1800);
    assert.deepEqual(ofType(events, 'pickup'), [{ type: 'pickup', tick: 0, logId: 'log-a', carried: 1 }]);
    assert.deepEqual(game.state.carried, ['log-a']);
    assert.deepEqual(game.state.worldLogs, ['log-z']);
    assert.equal(game.state.metrics.pickups, 1);
  });
});

describe('G04 carry capacity', () => {
  const start = center(5, 5); // (5632, 5632)
  const lodge = center(9, 5); // (9728, 5632), 4,096 east: outside the bank zone
  const logIds = ids('log', 14);
  const manifest = makeManifest({ start, lodge, logs: [...logIds].reverse().map((id) => log(id, start)) });
  const frames = new Script().idle(5).move(Compass.E, 8).move(Compass.W, 8).done();

  it('fills to 12 in ID order, signals once, and leaves the rest available', () => {
    const game = createGame(manifest);
    const first = advance(game, frames, 1);
    assert.deepEqual(first, [
      ...logIds.slice(0, 12).map((logId, i) => ({ type: 'pickup', tick: 0, logId, carried: i + 1 })),
      { type: 'capacityReached', tick: 0 },
    ]);
    assert.equal(game.state.carried.length, 12, 'the HUD reads carried === capacity');
    assert.deepEqual(game.state.worldLogs, ['log-13', 'log-14']);
    assert.deepEqual(advanceTo(game, frames, 15), [], 'standing on full logs emits nothing more');

    // East from tick 15: the 24th move (tick 38) reaches 1,024 from the lodge.
    assert.deepEqual(advanceTo(game, frames, 38), []);
    assert.deepEqual(advance(game, frames, 1), [{ type: 'deposit', tick: 38, count: 12, score: 12 }]);

    // Back west from tick 39: within 717 of the start on the 19th move (tick 57).
    assert.deepEqual(advanceTo(game, frames, 57), []);
    assert.deepEqual(advance(game, frames, 1), [
      { type: 'pickup', tick: 57, logId: 'log-13', carried: 1 },
      { type: 'pickup', tick: 57, logId: 'log-14', carried: 2 },
    ]);
    assert.deepEqual(checkInvariants(game), []);
  });
});

describe('G05 depositing and staying inside the lodge zone', () => {
  it('banks once per nonempty visit; empty visits do nothing', () => {
    const start = center(5, 5);
    const manifest = makeManifest({
      start,
      lodge: center(9, 5),
      logs: ['log-a', 'log-b', 'log-c'].map((id) => log(id, start)),
    });
    const frames = new Script()
      .move(Compass.E, 8)
      .idle(100)
      .move(Compass.W, 8)
      .move(Compass.E, 8)
      .idle(20)
      .done();
    const game = createGame(manifest);
    const events = advance(game, frames, 1800);
    assert.deepEqual(ofType(events, 'deposit'), [{ type: 'deposit', tick: 23, count: 3, score: 3 }]);
    assert.equal(game.state.score, 3);
    assert.deepEqual(game.state.banked, ['log-a', 'log-b', 'log-c']);
    assert.equal(game.state.metrics.deposits, 1);
    assert.equal(game.state.metrics.bestHaul, 3);
    assert.equal(game.state.metrics.firstDepositTick, 23);
  });

  it('starts with zero logs inside the zone without a deposit', () => {
    const manifest = makeManifest({ start: center(9, 5), lodge: center(9, 5), logs: [log('log-a', center(2, 20))] });
    const game = createGame(manifest);
    assert.deepEqual(ofType(advance(game, new Script().done(), 1800), 'deposit'), []);
    assert.equal(game.state.metrics.firstDepositTick, null);
  });

  it('records the best haul across several deposits', () => {
    const start = center(5, 5);
    const manifest = makeManifest({
      start,
      lodge: center(9, 5),
      logs: [
        ...['log-a', 'log-b'].map((id) => log(id, start)),
        ...['log-c', 'log-d', 'log-e'].map((id) => log(id, center(2, 5))),
      ],
    });
    const frames = new Script()
      .move(Compass.E, 8) // bank 2
      .move(Compass.W, 20) // 60 moves west to x = 1,024, collecting the three at x = 2,560
      .move(Compass.E, 20) // 60 moves back to x = 8,704: bank 3
      .done();
    const result = replayRun(manifest, frames);
    assert.ok(result.ok);
    assert.equal(result.summary.score, 5);
    assert.equal(result.summary.deposits, 2);
    assert.equal(result.summary.bestHaul, 3);
    assert.equal(result.summary.firstDepositTick, 23);
  });
});

describe('G11 the deposit deadline', () => {
  // Lodge at (12800, 12800). Moving east from sample 599 gives three moves,
  // on ticks 1797, 1798 and 1799.
  const lodge = center(12, 12);
  const run = (startX: number) => {
    const start = at(startX, 12800);
    const manifest = makeManifest({ start, lodge, logs: [log('log-a', start)] });
    const frames = new Script().until(599).move(Compass.E).done();
    return { manifest, frames, game: createGame(manifest) };
  };

  it('counts a deposit completed on the last legal tick', () => {
    // 1,446 away: 1,318 then 1,190 then 1,062 <= 1,126 on tick 1799.
    const { game, frames, manifest } = run(12800 - 1446);
    advanceTo(game, frames, 1799);
    assert.equal(game.state.carried.length, 1);
    assert.deepEqual(advance(game, frames, 1), [
      { type: 'deposit', tick: 1799, count: 1, score: 1 },
      { type: 'finished', tick: 1799, score: 1 },
    ]);
    assert.equal(game.state.finished, true);
    assert.equal(game.state.tick, 1800);
    const replay = replayRun(manifest, frames);
    assert.ok(replay.ok);
    assert.equal(replay.summary.score, 1);
  });

  it('does not count a deposit that would complete one tick too late', () => {
    // 128 further: 1,190 > 1,126 after the last move; it would bank on tick 1800.
    const { game, frames, manifest } = run(12800 - 1446 - 128);
    assert.deepEqual(ofType(advance(game, frames, 1800), 'deposit'), []);
    assert.equal(game.state.score, 0);
    assert.deepEqual(game.state.carried, ['log-a']);
    const hash = hashGameState(game.state);
    // Later actions cannot change the result.
    for (let i = 0; i < 30; i += 1) {
      assert.deepEqual(stepGame(game, { sample: 600 + i, direction: Compass.E, build: true }), []);
      assert.deepEqual(stepGame(game, null), []);
    }
    assert.equal(hashGameState(game.state), hash);
    const replay = replayRun(manifest, frames);
    assert.ok(replay.ok);
    assert.equal(replay.summary.score, 0);
    assert.equal(replay.summary.finalStateHash, hash);
  });
});
