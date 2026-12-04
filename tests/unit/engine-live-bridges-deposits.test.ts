/**
 * Shared bridges (C7 step 5), per-beaver deposits (step 6) and null
 * samples (step 1). A bridge any beaver builds is walkable by all; when two
 * beavers press at the same closed bridge on one tick, the one first in
 * P(t) builds it and the other fails with TAKEN and spends nothing. Each beaver banks its own
 * train into its own score. A null sample repeats the slot's direction
 * and never builds.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { BridgeSpec } from '../../src/shared/contracts/manifest.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import { checkLiveInvariants, createLiveGame, hashLiveState, replayLiveMatch } from '../../src/shared/game/live/index.ts';
import { Script, at, cell, center, log, makeManifest } from '../fixtures/replays/support.ts';
import { absent, liveAdvance, liveAdvanceTo, liveOfType, type SlotFrames } from '../fixtures/replays-live/support.ts';

// River in columns 8-9. Slot 0 spawns on the west anchor (7, 5); slot 1 at
// (7, 6) because (8, 5) and (8, 6) are water. (7, 6) is exactly 1,024 from
// the west anchor, so slot 1 can also press there.
const riverRows = Array.from({ length: 24 }, () => '........~~');
const bridgeA: BridgeSpec = { id: 'bridge-a', cost: 3, cells: [cell(8, 5), cell(9, 5)], anchors: [center(7, 5), center(10, 5)] };
const bridgeB: BridgeSpec = { id: 'bridge-b', cost: 2, cells: [cell(8, 6), cell(9, 6)], anchors: [center(7, 6), center(10, 6)] };

const river = (bridges: BridgeSpec[], slot1Logs = 0) =>
  makeManifest({
    rows: riverRows,
    start: center(7, 5),
    lodge: center(3, 12),
    bridges,
    logs: [
      ...['a-1', 'a-2', 'a-3'].map((id) => log(id, center(7, 5))),
      ...Array.from({ length: slot1Logs }, (_, i) => log(`b-${i + 1}`, center(7, 6))),
    ],
  });

describe('a shared bridge', () => {
  // Slot 0 builds on tick 0, crosses (moves on ticks 16-38 reach x = 10,624)
  // and turns south out of the way. Slot 1 waits, steps north onto row 5
  // (y = 5,504) and walks east across the bridge slot 0 built.
  const slot0 = (build: boolean) =>
    (build ? new Script().build() : new Script().idle()).idle(4).move(Compass.E, 8).move(Compass.S, 5).done();
  const slot1 = new Script().until(13).move(Compass.N, 3).move(Compass.E, 10).done();

  it('is walkable by every beaver once any beaver opens it', () => {
    const game = createLiveGame(river([bridgeA]), 2);
    assert.deepEqual(game.state.beavers[1] && [game.state.beavers[1].playerX, game.state.beavers[1].playerY], [7680, 6656]);
    const events = liveAdvanceTo(game, [slot0(true), slot1], 78);
    assert.deepEqual(liveOfType(events, 'buildStart'), [{ type: 'buildStart', tick: 0, slot: 0, bridgeId: 'bridge-a', cost: 3 }]);
    assert.deepEqual(liveOfType(events, 'bridgeOpen'), [{ type: 'bridgeOpen', tick: 15, slot: 0, bridgeId: 'bridge-a' }]);
    assert.deepEqual(liveOfType(events, 'bump'), []);
    const [builder, crosser] = game.state.beavers;
    assert.deepEqual([builder!.playerX, builder!.playerY], [10624, 7552]);
    assert.deepEqual([crosser!.playerX, crosser!.playerY], [11520, 5504], 'slot 1 crossed');
    assert.deepEqual(game.state.bridgeBuilders, { 'bridge-a': 0 });
    assert.deepEqual([builder!.metrics.bridgesBuilt, crosser!.metrics.bridgesBuilt], [1, 0]);
    assert.deepEqual(checkLiveInvariants(game), []);
  });

  it('blocks everyone while nobody has built it', () => {
    const game = createLiveGame(river([bridgeA]), 2);
    liveAdvanceTo(game, [slot0(false), slot1], 78);
    assert.equal(game.state.beavers[1]!.playerX, 8 * 1024 - 287);
    assert.equal(game.state.beavers[0]!.playerX, 8 * 1024 - 287);
  });
});

describe('two beavers pressing build at one bridge on the same tick', () => {
  const press = (sample: number) => {
    const game = createLiveGame(river([bridgeA], 3), 2);
    const frames = [0, 1].map(() => new Script().until(sample).build().done());
    const events = liveAdvanceTo(game, frames, sample * 3 + 1);
    return { game, events: events.filter((event) => event.type === 'buildStart' || event.type === 'buildFail') };
  };

  it('gives the bridge to the first slot in P(t); the other gets TAKEN and spends nothing', () => {
    const first = press(0); // P(0) = [0, 1]
    assert.deepEqual(first.events, [
      { type: 'buildStart', tick: 0, slot: 0, bridgeId: 'bridge-a', cost: 3 },
      { type: 'buildFail', tick: 0, slot: 1, reason: 'TAKEN', bridgeId: 'bridge-a', need: 0 },
    ]);
    assert.deepEqual(first.game.state.spent, ['a-1', 'a-2', 'a-3']);
    assert.deepEqual(first.game.state.beavers[1]!.carried, ['b-1', 'b-2', 'b-3']);
    assert.deepEqual(first.game.state.bridgeBuilders, { 'bridge-a': 0 });
    assert.deepEqual(checkLiveInvariants(first.game), []);

    const second = press(1); // P(3) = [1, 0]
    assert.deepEqual(second.events, [
      { type: 'buildStart', tick: 3, slot: 1, bridgeId: 'bridge-a', cost: 3 },
      { type: 'buildFail', tick: 3, slot: 0, reason: 'TAKEN', bridgeId: 'bridge-a', need: 0 },
    ]);
    assert.deepEqual(second.game.state.spent, ['b-1', 'b-2', 'b-3']);
    assert.deepEqual(second.game.state.bridgeBuilders, { 'bridge-a': 1 });
  });

  it('says TAKEN only while another beaver builds and no closed bridge is in reach', () => {
    // Slot 0 builds bridge-a on tick 0 (it opens on tick 15). Slot 1, 1,024
    // from the west anchor, presses on ticks 3 and 15.
    const game = createLiveGame(river([bridgeA], 3), 2);
    const frames = [new Script().build().done(), new Script().idle().build().idle(3).build().done()];
    const events = liveAdvanceTo(game, frames, 16);
    assert.deepEqual(liveOfType(events, 'buildFail'), [
      { type: 'buildFail', tick: 3, slot: 1, reason: 'TAKEN', bridgeId: 'bridge-a', need: 0 },
      // Open by then: an OPEN bridge is never TAKEN.
      { type: 'buildFail', tick: 15, slot: 1, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 },
    ]);
    assert.deepEqual(game.state.beavers[1]!.carried, ['b-1', 'b-2', 'b-3']);

    // With bridge-b (closed, in reach) as well, slot 1 builds that instead.
    const both = createLiveGame(river([bridgeA, bridgeB], 3), 2);
    const started = liveOfType(liveAdvanceTo(both, frames, 4), 'buildStart');
    assert.deepEqual(started, [
      { type: 'buildStart', tick: 0, slot: 0, bridgeId: 'bridge-a', cost: 3 },
      { type: 'buildStart', tick: 3, slot: 1, bridgeId: 'bridge-b', cost: 2 },
    ]);
  });

  it('lets two beavers build two different bridges on the same tick', () => {
    const game = createLiveGame(river([bridgeA, bridgeB], 3), 2);
    const events = liveAdvanceTo(game, [new Script().build().done(), new Script().build().done()], 16);
    assert.deepEqual(liveOfType(events, 'buildStart'), [
      { type: 'buildStart', tick: 0, slot: 0, bridgeId: 'bridge-a', cost: 3 },
      { type: 'buildStart', tick: 0, slot: 1, bridgeId: 'bridge-b', cost: 2 },
    ]);
    // Step 2 runs in P(15) = [1, 0] order, so slot 1's bridge opens first.
    assert.deepEqual(liveOfType(events, 'bridgeOpen'), [
      { type: 'bridgeOpen', tick: 15, slot: 1, bridgeId: 'bridge-b' },
      { type: 'bridgeOpen', tick: 15, slot: 0, bridgeId: 'bridge-a' },
    ]);
    assert.deepEqual(game.state.bridgeBuilders, { 'bridge-a': 0, 'bridge-b': 1 });
    assert.deepEqual(game.state.beavers[1]!.carried, ['b-1']);
    assert.deepEqual(checkLiveInvariants(game), []);
  });
});

describe('deposits per beaver', () => {
  // Spawns (10752, 12800) and (11776, 12800); the lodge sits midway, 2,048 north.
  const manifest = makeManifest({
    start: center(10, 12),
    lodge: at(11264, 10752),
    logs: [...['p-1', 'p-2'].map((id) => log(id, center(10, 12))), ...['q-1', 'q-2', 'q-3'].map((id) => log(id, center(11, 12)))],
  });

  it('banks each train into its own beaver score, even on the same tick', () => {
    const game = createLiveGame(manifest, 2);
    // Both walk north from tick 0: within 1,126 of the lodge on the 9th move (tick 8).
    const events = liveAdvance(game, [new Script().move(Compass.N, 4).done(), new Script().move(Compass.N, 4).done()], 60);
    assert.deepEqual(liveOfType(events, 'deposit'), [
      { type: 'deposit', tick: 8, slot: 0, count: 2, score: 2 },
      { type: 'deposit', tick: 8, slot: 1, count: 3, score: 3 },
    ]);
    assert.deepEqual(game.state.beavers.map((beaver) => [beaver.score, beaver.banked]), [
      [2, ['p-1', 'p-2']],
      [3, ['q-1', 'q-2', 'q-3']],
    ]);
  });

  it('keeps each beaver on its own clock', () => {
    const game = createLiveGame(manifest, 2);
    const events = liveAdvance(game, [new Script().move(Compass.N, 4).done(), new Script().idle().move(Compass.N, 4).done()], 60);
    assert.deepEqual(
      liveOfType(events, 'deposit').map((deposit) => [deposit.tick, deposit.slot, deposit.score]),
      [
        [8, 0, 2],
        [11, 1, 3],
      ]
    );
    const finished = liveAdvance(game, [absent(), absent()], 1800);
    assert.deepEqual(finished.at(-1), { type: 'finished', tick: 1799, scores: [2, 3] });
    assert.deepEqual(game.state.beavers.map((beaver) => beaver.metrics.firstDepositTick), [8, 11]);
  });
});

describe('null samples', () => {
  const manifest = makeManifest({ start: center(5, 5), logs: [log('log-a', center(20, 20))] });

  it('repeat the previous direction without a build', () => {
    const withNulls: (InputSample | null)[] = absent();
    withNulls[0] = { sample: 0, direction: Compass.E, build: true };
    withNulls[20] = { sample: 20, direction: Compass.S, build: false };
    const explicit = new Script().move(Compass.E, 1, true).move(Compass.E, 19).move(Compass.S, 580).done();
    const a = replayLiveMatch(manifest, [withNulls]);
    const b = replayLiveMatch(manifest, [explicit]);
    assert.ok(a.ok && b.ok);
    assert.equal(a.finalStateHash, b.finalStateHash);

    const game = createLiveGame(manifest, 1);
    const events = liveAdvance(game, [withNulls], 60);
    assert.deepEqual(liveOfType(events, 'buildFail').map((fail) => fail.tick), [0], 'only the real press');
    assert.equal(game.state.beavers[0]!.playerX, 5632 + 60 * 128);
  });

  it('leave a player whose input never arrives idle at the spawn', () => {
    const game = createLiveGame(manifest, 3);
    const spawn = game.state.beavers.map((beaver) => [beaver.playerX, beaver.playerY]);
    const frames: SlotFrames[] = [new Script().move(Compass.N, 30).done(), absent(), absent()];
    liveAdvance(game, frames, 1800);
    assert.deepEqual(game.state.beavers.slice(1).map((beaver) => [beaver.playerX, beaver.playerY]), spawn.slice(1));
    const replay = replayLiveMatch(manifest, frames);
    assert.ok(replay.ok);
    assert.equal(replay.finalStateHash, hashLiveState(game.state));
  });
});
