/**
 * Consistency with the solo engine: a one-beaver bb-live-1 match must play
 * exactly like bb-rules-1 on the same inputs. Same position, train, bank,
 * score, bridges and metrics after every tick, and the same events once
 * the live `slot` fields are dropped. Run on busy scripts and on the frames
 * of every solo golden fixture (banking, bridges, capacity, timeout).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { GameEvent, InputSample } from '../../src/shared/contracts/engine.ts';
import type { LiveEvent } from '../../src/shared/contracts/live.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { createGame, replayRun, stepGame } from '../../src/shared/game/index.ts';
import { createLiveGame, replayLiveMatch, stepLiveGame } from '../../src/shared/game/live/index.ts';
import { TICKS, busyScript, decodeRuns, loadM0, repoPath, type SampleRun } from '../fixtures/replays/support.ts';

/** A live event as the solo engine would have reported it. */
const asSolo = (event: LiveEvent): GameEvent => {
  if (event.type === 'finished') return { type: 'finished', tick: event.tick, score: event.scores[0]! };
  if (event.type === 'bump' || event.type === 'scatter') throw new Error(`a lone beaver cannot ${event.type}`);
  const { slot: _slot, ...rest } = event;
  return rest as GameEvent;
};

const compareTickByTick = (manifest: DailyManifest, frames: readonly InputSample[]): void => {
  const solo = createGame(manifest);
  const live = createLiveGame(manifest, 1);
  for (let tick = 0; tick < TICKS; tick += 1) {
    const sample = tick % 3 === 0 ? frames[tick / 3]! : null;
    const soloEvents = stepGame(solo, sample);
    const liveEvents = stepLiveGame(live, [sample]);
    assert.deepEqual(liveEvents.map(asSolo), soloEvents, `events on tick ${tick}`);
    const s = solo.state;
    const beaver = live.state.beavers[0]!;
    assert.deepEqual(
      {
        x: beaver.playerX,
        y: beaver.playerY,
        direction: beaver.direction,
        facing: beaver.facing,
        carried: beaver.carried,
        banked: beaver.banked,
        score: beaver.score,
        construction: beaver.construction,
        world: live.state.worldLogs.map((log) => log.id),
        spent: live.state.spent,
        bridges: live.state.bridges,
        finished: live.state.finished,
      },
      {
        x: s.playerX,
        y: s.playerY,
        direction: s.direction,
        facing: s.facing,
        carried: s.carried,
        banked: s.banked,
        score: s.score,
        construction: s.construction,
        world: s.worldLogs,
        spent: s.spent,
        bridges: s.bridges,
        finished: s.finished,
      },
      `state after tick ${tick}`
    );
  }
  const soloResult = replayRun(manifest, frames);
  const liveResult = replayLiveMatch(manifest, [frames]);
  assert.ok(soloResult.ok && liveResult.ok);
  const summary = soloResult.summary;
  assert.deepEqual(liveResult.summaries, [
    {
      slot: 0,
      score: summary.score,
      bestHaul: summary.bestHaul,
      deposits: summary.deposits,
      bridgesBuilt: summary.bridgesBuilt,
      bumps: 0,
      logsLost: 0,
      firstDepositTick: summary.firstDepositTick,
    },
  ]);
  assert.equal(liveResult.state.beavers[0]!.metrics.pickups, summary.pickups);
};

type SoloGolden = { name: string; manifest: { path: string } | { inline: DailyManifest }; frames: SampleRun[] };
const goldenDir = repoPath('tests/fixtures/replays/');
const goldens = readdirSync(goldenDir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(new URL(file, goldenDir), 'utf8')) as SoloGolden);

describe('a one-beaver live match plays exactly like the solo engine', () => {
  for (const seed of [1, 2, 11, 42]) {
    it(`busy script seed ${seed} on m0`, () => compareTickByTick(loadM0(), busyScript(seed)));
  }

  for (const golden of goldens) {
    it(`solo golden ${golden.name}`, () => {
      const manifest =
        'path' in golden.manifest
          ? (JSON.parse(readFileSync(repoPath(golden.manifest.path), 'utf8')) as DailyManifest)
          : golden.manifest.inline;
      compareTickByTick(manifest, decodeRuns(golden.frames));
    });
  }

  it('covers solo goldens with bridges, capacity and the last tick', () => {
    const names = goldens.map((golden) => golden.name);
    for (const name of ['bridge-path', 'two-bridges', 'full-capacity', 'final-tick-deposit', 'construction-at-timeout']) {
      assert.ok(names.includes(name), name);
    }
  });

  it('spawns the lone beaver exactly at the manifest start', () => {
    const manifest = loadM0();
    const beaver = createLiveGame(manifest, 1).state.beavers[0]!;
    assert.deepEqual([beaver.playerX, beaver.playerY], [manifest.playerStart.positionX, manifest.playerStart.positionY]);
  });
});
