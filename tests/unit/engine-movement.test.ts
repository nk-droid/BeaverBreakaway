/**
 * G01: movement on land and into blocked terrain from every direction, with
 * exact integer positions (D-004: speed 128/tick, square half-extent 287,
 * half-open boxes, X then Y snap-to-edge, world clamp).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DIRECTIONS_V1 } from '../../src/shared/contracts/directions.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import { checkInvariants, createGame, stepGame } from '../../src/shared/game/index.ts';
import type { Game } from '../../src/shared/contracts/engine.ts';
import { IDLE, Script, advance, at, center, makeManifest } from '../fixtures/replays/support.ts';

const R = 287;

/** Holds one direction for `samples` samples from a fresh game, checking invariants each tick. */
const hold = (game: Game, direction: number, samples: number): void => {
  const frames = new Script().move(direction, samples).done();
  for (let i = 0; i < samples * 3; i += 1) {
    const tick = game.state.tick;
    stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null);
    assert.deepEqual(checkInvariants(game), [], `tick ${tick}`);
  }
};

const position = (game: Game): [number, number] => [game.state.playerX, game.state.playerY];

// A 2x2 pond at tiles (8..9, 8..9).
const pondRows = [...Array.from({ length: 8 }, () => ''), '........~~', '........~~'];

describe('G01 movement on open land', () => {
  it('moves by the committed integer vector on every tick of a sample', () => {
    const game = createGame(makeManifest({ start: center(5, 5) }));
    const frames = new Script().move(Compass.E).move(Compass.SE).move(1).idle().done();
    advance(game, frames, 1);
    assert.deepEqual(position(game), [5632 + 128, 5632]);
    advance(game, frames, 2);
    assert.deepEqual(position(game), [5632 + 384, 5632]);
    advance(game, frames, 3);
    assert.deepEqual(DIRECTIONS_V1[Compass.SE], [91, 91]);
    assert.deepEqual(position(game), [6016 + 273, 5632 + 273]);
    advance(game, frames, 3);
    assert.deepEqual(DIRECTIONS_V1[1], [128, 3]);
    assert.deepEqual(position(game), [6289 + 384, 5905 + 9]);
    advance(game, frames, 3);
    assert.deepEqual(position(game), [6673, 5914], 'idle does not move');
  });

  it('clamps the box inside the world on every edge', () => {
    const west = createGame(makeManifest({ start: center(1, 1) }));
    hold(west, Compass.NW, 20);
    assert.deepEqual(position(west), [R, R]);
    const east = createGame(makeManifest({ start: center(22, 22) }));
    hold(east, Compass.SE, 20);
    assert.deepEqual(position(east), [24 * 1024 - R, 24 * 1024 - R]);
  });
});

describe('G01 collision with blocked water', () => {
  it('snaps flush to the water edge when moving +x, -x, +y and -y', () => {
    const cases: [string, ReturnType<typeof center>, number, [number, number]][] = [
      ['+x', center(5, 8), Compass.E, [8 * 1024 - R, 8704]],
      ['-x', center(12, 9), Compass.W, [10 * 1024 + R, 9728]],
      ['+y', center(8, 5), Compass.S, [8704, 8 * 1024 - R]],
      ['-y', center(9, 12), Compass.N, [9728, 10 * 1024 + R]],
    ];
    for (const [name, start, direction, expected] of cases) {
      const game = createGame(makeManifest({ rows: pondRows, start }));
      hold(game, direction, 12);
      assert.deepEqual(position(game), expected, name);
    }
  });

  it('reaches the edge on the exact tick and never crosses it', () => {
    const game = createGame(makeManifest({ rows: pondRows, start: center(5, 8) }));
    const frames = new Script().move(Compass.E, 20).done();
    advance(game, frames, 17);
    assert.equal(game.state.playerX, 5632 + 17 * 128, 'after 17 free moves');
    advance(game, frames, 1);
    assert.equal(game.state.playerX, 7905, 'the 18th move would overlap column 8, so it snaps');
    for (let i = 0; i < 40; i += 1) {
      advance(game, frames, 1);
      assert.equal(game.state.playerX, 7905);
    }
  });

  it('slides along an edge when moving diagonally into it', () => {
    const game = createGame(makeManifest({ rows: pondRows, start: center(6, 6) }));
    hold(game, Compass.SE, 5);
    // X is free while the box is still above row 8; Y then hits (8,8) and snaps.
    assert.deepEqual(position(game), [6656 + 15 * 91, 8 * 1024 - R]);
  });

  it('has no diagonal bypass between two corner-touching blocks', () => {
    // Rocks at (8,7) and (7,8) touch only at a corner; (8,8) is open beyond them.
    const rows = ['', '', '', '', '', '', '', '........R', '.......R'];
    const southEast = createGame(makeManifest({ rows, start: center(7, 7) }));
    hold(southEast, Compass.SE, 1);
    assert.deepEqual(position(southEast), [7905, 7905]);
    hold(southEast, Compass.SE, 20);
    assert.deepEqual(position(southEast), [7905, 7905]);

    const northWest = createGame(makeManifest({ rows, start: center(8, 8) }));
    hold(northWest, Compass.NW, 20);
    assert.deepEqual(position(northWest), [8 * 1024 + R, 8 * 1024 + R]);
  });

  it('keeps the box legal from every one of the 256 directions in an enclosed pocket', () => {
    // A 3x3 grass pocket (10..12, 10..12) inside a ring of water.
    const rows = Array.from({ length: 14 }, (_, y) =>
      y < 9 ? '' : y === 9 || y === 13 ? '.........~~~~~' : '.........~...~'
    );
    const manifest = makeManifest({ rows, start: center(11, 11) });
    for (let direction = 0; direction <= IDLE; direction += 1) {
      const game = createGame(manifest);
      hold(game, direction, 20);
      const [x, y] = position(game);
      assert.ok(x >= 10 * 1024 + R && x <= 13 * 1024 - R, `direction ${direction} x ${x}`);
      assert.ok(y >= 10 * 1024 + R && y <= 13 * 1024 - R, `direction ${direction} y ${y}`);
    }
    const expectations: [number, [number, number]][] = [
      [Compass.E, [13 * 1024 - R, 11776]],
      [Compass.SE, [13 * 1024 - R, 13 * 1024 - R]],
      [Compass.S, [11776, 13 * 1024 - R]],
      [Compass.SW, [10 * 1024 + R, 13 * 1024 - R]],
      [Compass.W, [10 * 1024 + R, 11776]],
      [Compass.NW, [10 * 1024 + R, 10 * 1024 + R]],
      [Compass.N, [11776, 10 * 1024 + R]],
      [Compass.NE, [13 * 1024 - R, 10 * 1024 + R]],
    ];
    for (const [direction, expected] of expectations) {
      const game = createGame(manifest);
      hold(game, direction, 20);
      assert.deepEqual(position(game), expected, `compass ${direction}`);
    }
  });

  it('treats box edges as half-open intervals', () => {
    const game = createGame(makeManifest({ rows: pondRows, start: at(7905, 8704) }));
    assert.deepEqual(checkInvariants(game), [], 'flush against column 8 is legal');
    game.state.playerX = 7906;
    assert.match(checkInvariants(game).join('\n'), /overlaps blocked terrain/);
  });

  it('blocks trees and rocks exactly like water, and walks on path tiles', () => {
    const rows = ['', '', '', '', '', '===T', '===R'];
    const tree = createGame(makeManifest({ rows, start: center(0, 5) }));
    hold(tree, Compass.E, 10);
    assert.deepEqual(position(tree), [3 * 1024 - R, 5632]);
    const rock = createGame(makeManifest({ rows, start: center(0, 6) }));
    hold(rock, Compass.E, 10);
    assert.deepEqual(position(rock), [3 * 1024 - R, 6656]);
  });

  it('glides around a slight corner clip via cardinal corner-assist while stopping dead on broad walls', () => {
    // 1-tile corridor opening at (6, 5) between trees at (6, 4) and (6, 6).
    const rows = ['', '', '', '', '......T', '', '......T'];
    // Flush against column 6 on x = 6*1024 - R, clipping (6, 4) slightly by 200 units.
    const topClip = createGame(makeManifest({ rows, start: at(6 * 1024 - R, 5 * 1024 + R - 200) }));
    hold(topClip, Compass.E, 6);
    assert.ok(topClip.state.playerX > 6 * 1024, 'guided cleanly into the 1-tile opening');
    assert.ok(topClip.state.playerY >= 5 * 1024 + R);

    // Symmetrically moving north into a south-east corner clip (water at (4, 5), open at (5, 5)).
    const yRows = ['', '', '', '', '', '....~'];
    const northClip = createGame(makeManifest({ rows: yRows, start: at(5 * 1024 + R - 180, 6 * 1024 + R) }));
    hold(northClip, Compass.N, 6);
    assert.ok(northClip.state.playerY < 6 * 1024, 'guided north past the corner clip');
    assert.ok(northClip.state.playerX >= 5 * 1024 + R);

    // Center hit > half-width on flat wall never triggers corner assist.
    const flat = createGame(makeManifest({ rows: pondRows, start: center(7, 8) }));
    hold(flat, Compass.E, 6);
    assert.deepEqual(position(flat), [8 * 1024 - R, 8 * 1024 + 512]);
  });
});
