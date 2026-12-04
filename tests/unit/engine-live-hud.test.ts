/**
 * liveBuildTarget, the live HUD's contextual bridge: the same rules as a
 * build press. For a one-beaver match it must agree with solo buildTarget
 * on every tick (solo returns null while building; live says BUILDING).
 * With several beavers it reports TAKEN while someone else builds the only
 * bridge in reach, and each status matches what a press then does.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { BridgeSpec, DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { buildTarget, createGame, stepGame } from '../../src/shared/game/index.ts';
import { createLiveGame, liveBuildTarget, stepLiveGame, type LiveBuildTarget } from '../../src/shared/game/live/index.ts';
import { Script, TICKS, busyScript, cell, center, decodeRuns, loadM0, log, makeManifest, repoPath, type SampleRun } from '../fixtures/replays/support.ts';
import { liveAdvance, liveAdvanceTo } from '../fixtures/replays-live/support.ts';

type SoloGolden = { name: string; manifest: { path: string } | { inline: DailyManifest }; frames: SampleRun[] };
const goldenDir = repoPath('tests/fixtures/replays/');
const soloGoldens = readdirSync(goldenDir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(new URL(file, goldenDir), 'utf8')) as SoloGolden);

/** Steps solo and one-beaver live in lockstep, comparing the HUD helpers between ticks. */
const parity = (manifest: DailyManifest, frames: readonly InputSample[], seen: Record<string, number>): void => {
  const solo = createGame(manifest);
  const live = createLiveGame(manifest, 1);
  for (let tick = 0; tick <= TICKS; tick += 1) {
    const expected = buildTarget(solo);
    const actual = liveBuildTarget(live, 0);
    const construction = solo.state.construction;
    if (construction !== null && !solo.state.finished) {
      const cost = manifest.bridges.find((bridge) => bridge.id === construction.bridgeId)!.cost;
      assert.equal(expected, null);
      assert.deepEqual(actual, {
        status: 'BUILDING',
        bridgeId: construction.bridgeId,
        cost,
        need: 0,
        affordable: false,
        builder: 0,
        ticksLeft: construction.ticksLeft,
      });
      seen.building = (seen.building ?? 0) + 1;
    } else if (expected === null) {
      assert.equal(actual, null, `tick ${tick}`);
      seen.none = (seen.none ?? 0) + 1;
    } else {
      assert.deepEqual(actual, {
        status: 'AVAILABLE',
        ...expected,
        need: Math.max(0, expected.cost - solo.state.carried.length),
        builder: null,
        ticksLeft: null,
      });
      seen[expected.affordable ? 'affordable' : 'short'] = (seen[expected.affordable ? 'affordable' : 'short'] ?? 0) + 1;
    }
    if (tick === TICKS) break;
    const sample = tick % 3 === 0 ? frames[tick / 3]! : null;
    stepGame(solo, sample);
    stepLiveGame(live, [sample]);
  }
};

describe('liveBuildTarget matches solo buildTarget for one beaver', () => {
  it('on every tick of every solo golden route and some busy scripts', () => {
    const seen: Record<string, number> = {};
    for (const golden of soloGoldens) {
      const manifest =
        'path' in golden.manifest
          ? (JSON.parse(readFileSync(repoPath(golden.manifest.path), 'utf8')) as DailyManifest)
          : golden.manifest.inline;
      parity(manifest, decodeRuns(golden.frames), seen);
    }
    for (const seed of [1, 11, 42]) parity(loadM0(), busyScript(seed), seen);
    for (const key of ['none', 'affordable', 'short', 'building']) assert.ok(seen[key], `${key}: ${JSON.stringify(seen)}`);
  });
});

describe('liveBuildTarget with several beavers', () => {
  // River in columns 8-9; slot 0 spawns on the west anchor (7, 5), slot 1 at
  // (7, 6), exactly 1,024 from it. Each starts on three logs of its own.
  const bridgeA: BridgeSpec = { id: 'bridge-a', cost: 3, cells: [cell(8, 5), cell(9, 5)], anchors: [center(7, 5), center(10, 5)] };
  const river = (slot1Logs: number) =>
    makeManifest({
      rows: Array.from({ length: 24 }, () => '........~~'),
      start: center(7, 5),
      lodge: center(3, 12),
      bridges: [bridgeA],
      logs: [
        ...['a-1', 'a-2', 'a-3'].map((id) => log(id, center(7, 5))),
        ...Array.from({ length: slot1Logs }, (_, i) => log(`b-${i + 1}`, center(7, 6))),
      ],
    });

  it('reports AVAILABLE with the logs still needed', () => {
    const game = createLiveGame(river(1), 2);
    liveAdvance(game, [new Script().done(), new Script().done()], 1);
    const available = (need: number): LiveBuildTarget => ({
      status: 'AVAILABLE',
      bridgeId: 'bridge-a',
      cost: 3,
      need,
      affordable: need === 0,
      builder: null,
      ticksLeft: null,
    });
    assert.deepEqual(liveBuildTarget(game, 0), available(0));
    assert.deepEqual(liveBuildTarget(game, 1), available(2));
  });

  it('reports BUILDING to the builder and TAKEN to the other, then nothing once open', () => {
    const game = createLiveGame(river(3), 2);
    // Slot 0 presses on tick 0; slot 1 presses on tick 3, as its HUD predicted.
    const frames = [new Script().build().done(), new Script().idle().build().done()];
    liveAdvanceTo(game, frames, 3);
    assert.deepEqual(liveBuildTarget(game, 0), {
      status: 'BUILDING',
      bridgeId: 'bridge-a',
      cost: 3,
      need: 0,
      affordable: false,
      builder: 0,
      ticksLeft: 13,
    });
    const taken = liveBuildTarget(game, 1);
    assert.deepEqual(taken, { status: 'TAKEN', bridgeId: 'bridge-a', cost: 3, need: 0, affordable: false, builder: 0, ticksLeft: 13 });
    const press = liveAdvance(game, frames, 1).filter((event) => event.type === 'buildFail');
    assert.deepEqual(press, [{ type: 'buildFail', tick: 3, slot: 1, reason: 'TAKEN', bridgeId: 'bridge-a', need: 0 }]);
    liveAdvanceTo(game, frames, 16);
    assert.equal(liveBuildTarget(game, 0), null, 'an OPEN bridge is no target');
    assert.equal(liveBuildTarget(game, 1), null);
  });

  it('is null out of reach, for an unknown slot and once the match is over', () => {
    const game = createLiveGame(makeManifest({ start: center(3, 3), bridges: [bridgeA], rows: Array.from({ length: 24 }, () => '........~~') }), 2);
    assert.equal(liveBuildTarget(game, 0), null);
    assert.equal(liveBuildTarget(game, 5), null);
    const near = createLiveGame(river(0), 1);
    liveAdvance(near, [new Script().done()], TICKS);
    assert.equal(liveBuildTarget(near, 0), null);
  });
});
