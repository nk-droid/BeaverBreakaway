/**
 * bb-live-1 spawns and priority: the square spiral of whole-tile offsets
 * from playerStart (skipping blocked, unreachable and out-of-world points),
 * the rotated priority order P(t), and a race for one log that exactly one
 * beaver wins, by priority that rotates every sample.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Compass } from '../../src/shared/contracts/rules.ts';
import { priorityOrder } from '../../src/shared/game/live/engine.ts';
import { checkLiveInvariants, createLiveGame } from '../../src/shared/game/live/index.ts';
import { Script, at, center, loadM0, log, makeManifest } from '../fixtures/replays/support.ts';
import { liveAdvance, liveAdvanceTo, liveOfType } from '../fixtures/replays-live/support.ts';

const spawnsOf = (manifest: ReturnType<typeof makeManifest>, players: number): [number, number][] =>
  createLiveGame(manifest, players).state.beavers.map((beaver) => [beaver.playerX, beaver.playerY]);

const tiles = (...list: [number, number][]): [number, number][] =>
  list.map(([tx, ty]) => [tx * 1024 + 512, ty * 1024 + 512]);

describe('spawn spiral', () => {
  it('walks a square spiral from the start on open ground: E, S, W, W, N, N, E', () => {
    assert.deepEqual(
      spawnsOf(makeManifest({ start: center(10, 10) }), 8),
      tiles([10, 10], [11, 10], [11, 11], [10, 11], [9, 11], [9, 10], [9, 9], [10, 9])
    );
  });

  it('skips blocked tiles and keeps every spawn at least a tile apart', () => {
    const rows = ['', '', '', '', '', '', '', '', '', '', '...........R'];
    const spawns = spawnsOf(makeManifest({ rows, start: center(10, 10) }), 8);
    assert.deepEqual(spawns, tiles([10, 10], [11, 11], [10, 11], [9, 11], [9, 10], [9, 9], [10, 9], [11, 9]));
    for (let i = 0; i < spawns.length; i += 1) {
      for (let j = i + 1; j < spawns.length; j += 1) {
        const [ax, ay] = spawns[i]!;
        const [bx, by] = spawns[j]!;
        assert.ok((ax - bx) ** 2 + (ay - by) ** 2 >= 1024 * 1024);
      }
    }
  });

  it('never spawns across water the start cannot reach', () => {
    // A river in column 6 from top to bottom; the start is west of it.
    const rows = Array.from({ length: 24 }, () => '......~');
    const spawns = spawnsOf(makeManifest({ rows, start: center(5, 5) }), 8);
    assert.ok(spawns.every(([x]) => x < 6 * 1024), JSON.stringify(spawns));
    assert.deepEqual(spawns[1], tiles([5, 6])[0], 'east is water, so the second spawn is south');
  });

  it('stays inside the world at a corner', () => {
    const spawns = spawnsOf(makeManifest({ start: center(0, 0) }), 8);
    assert.deepEqual(spawns.slice(0, 4), tiles([0, 0], [1, 0], [1, 1], [0, 1]));
    assert.ok(spawns.every(([x, y]) => x >= 287 && y >= 287));
  });

  it('throws when the map cannot host the players', () => {
    // A one-tile pocket: the start tile is the only reachable spawn.
    const rows = ['', '', '', '.~~~', '.~.~', '.~~~'];
    const manifest = makeManifest({ rows, start: center(2, 4) });
    assert.equal(spawnsOf(manifest, 1).length, 1);
    assert.throws(() => createLiveGame(manifest, 2), /only 1 legal spawn points for 2 beavers/);
  });

  it('spawns legal, non-overlapping beavers on the m0 fixture', () => {
    const game = createLiveGame(loadM0(), 8);
    assert.deepEqual(checkLiveInvariants(game), []);
    assert.deepEqual(
      game.state.beavers.map((beaver) => [beaver.playerX, beaver.playerY]),
      tiles([5, 11], [6, 11], [6, 12], [5, 12], [4, 12], [4, 11], [4, 10], [5, 10])
    );
  });
});

describe('rotated priority P(t)', () => {
  it('rotates the slots by one every sample', () => {
    assert.deepEqual(priorityOrder(0, 4), [0, 1, 2, 3]);
    assert.deepEqual(priorityOrder(2, 4), [0, 1, 2, 3]);
    assert.deepEqual(priorityOrder(3, 4), [1, 2, 3, 0]);
    assert.deepEqual(priorityOrder(11, 4), [3, 0, 1, 2]);
    assert.deepEqual(priorityOrder(12, 4), [0, 1, 2, 3]);
    assert.deepEqual(priorityOrder(1799, 8), [7, 0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(priorityOrder(500, 1), [0]);
  });
});

describe('two beavers racing for the same log', () => {
  // Slots 0 and 1 spawn at (10752, 10752) and (11776, 10752), 1,024 apart.
  // The log sits midway, 2,000 south: both get within 717 on the 12th move.
  const manifest = makeManifest({ start: center(10, 10), logs: [log('log-prize', at(11264, 10752 + 2000))] });

  const race = (startSample: number) => {
    const frames = [0, 1].map(() => new Script().until(startSample).move(Compass.S, 10).done());
    const game = createLiveGame(manifest, 2);
    const events = liveAdvance(game, frames, 90);
    return { events, game };
  };

  it('goes to the slot first in P(t) when both qualify on the same tick', () => {
    // Moving from tick 0, the 12th move is tick 11: P(11) = [1, 0].
    const early = race(0);
    assert.deepEqual(liveOfType(early.events, 'pickup'), [
      { type: 'pickup', tick: 11, slot: 1, logId: 'log-prize', carried: 1 },
    ]);
    assert.deepEqual(early.game.state.beavers.map((b) => b.carried.length), [0, 1]);
    // Moving from tick 3, the 12th move is tick 14: P(14) = [0, 1].
    const late = race(1);
    assert.deepEqual(liveOfType(late.events, 'pickup'), [
      { type: 'pickup', tick: 14, slot: 0, logId: 'log-prize', carried: 1 },
    ]);
    assert.deepEqual(liveOfType(late.events, 'bump'), [], 'side by side, 1,024 apart: no contact');
    assert.deepEqual(checkLiveInvariants(late.game), []);
  });

  it('still gives a log within reach of several beavers to exactly one per tick', () => {
    const game = createLiveGame(makeManifest({ start: center(10, 10), logs: [log('log-prize', at(11264, 10752))] }), 2);
    const events = liveAdvanceTo(game, [new Script().done(), new Script().done()], 30);
    // 512 from each beaver: both qualify on tick 0, P(0) = [0, 1].
    assert.deepEqual(liveOfType(events, 'pickup'), [{ type: 'pickup', tick: 0, slot: 0, logId: 'log-prize', carried: 1 }]);
  });
});
