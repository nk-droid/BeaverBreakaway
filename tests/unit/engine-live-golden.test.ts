/**
 * bb-live-1 golden fixtures (tests/fixtures/replays-live). Each pins the
 * manifest by content hash, the per-slot frames (with missing samples), the
 * per-slot summaries, the final state hash and a hash of the whole event
 * list, so any live engine change that alters a result fails here. Each
 * fixture must also still show its scenario. Re-record only for a
 * deliberate rules change: tests/fixtures/replays-live/record.ts.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import type { LiveEvent, LiveGameState, LiveSlotSummary } from '../../src/shared/contracts/live.ts';
import { computeContentHash, parseManifest, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { checkLiveInvariants, cloneLiveGame, createLiveGame, replayLiveMatch } from '../../src/shared/game/live/index.ts';
import { SAMPLES, TICKS, repoPath } from '../fixtures/replays/support.ts';
import { decodeLiveRuns, liveAdvance, liveOfType, type LiveRun } from '../fixtures/replays-live/support.ts';

type LiveGolden = {
  name: string;
  description: string;
  rulesVersion: string;
  contentHash: string;
  manifest: { path: string } | { inline: DailyManifest };
  players: number;
  frames: LiveRun[][];
  expectedSummaries: LiveSlotSummary[];
  expectedFinalStateHash: string;
  expectedEventsHash: string;
  keyEvents: LiveEvent[];
};

const dir = repoPath('tests/fixtures/replays-live/');
const goldens: LiveGolden[] = readdirSync(dir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as LiveGolden);

const manifestOf = (golden: LiveGolden): DailyManifest =>
  'path' in golden.manifest
    ? (JSON.parse(readFileSync(repoPath(golden.manifest.path), 'utf8')) as DailyManifest)
    : golden.manifest.inline;

const soloSummary = (name: string): { score: number; bestHaul: number; deposits: number; bridgesBuilt: number } =>
  (JSON.parse(readFileSync(repoPath(`tests/fixtures/replays/${name}.json`), 'utf8')) as { expectedSummary: never }).expectedSummary;

/** What each fixture must still demonstrate, beyond matching its hashes. */
const intent: Record<string, (summaries: LiveSlotSummary[], events: LiveEvent[], state: LiveGameState) => void> = {
  'm0-eight-busy': (summaries, events) => {
    assert.equal(summaries.length, 8);
    assert.ok(liveOfType(events, 'bump').length >= 10);
    assert.ok(liveOfType(events, 'scatter').length >= 5);
    assert.ok(summaries.some((s) => s.score > 0));
  },
  'm0-shared-bridge': (summaries, _events, state) => {
    assert.deepEqual(state.bridgeBuilders, { 'bridge-mid': 0 });
    assert.equal(summaries[1]!.bridgesBuilt, 0);
    assert.ok(summaries[1]!.score > 0, 'the non-builder banks east logs over the shared bridge');
    assert.ok(state.beavers[1]!.banked.some((id) => id >= 'log-10' && id <= 'log-22'));
  },
  'm0-west-contest': (summaries, events) => {
    assert.ok(liveOfType(events, 'bump').length >= 1);
    assert.ok(summaries.every((s) => s.logsLost > 0 && s.score > 0));
  },
  'river-two-builders': (summaries, events) => {
    assert.deepEqual(
      events.filter((e) => e.type === 'buildStart' || e.type === 'buildFail').slice(0, 2),
      [
        { type: 'buildStart', tick: 0, slot: 0, bridgeId: 'bridge-a', cost: 3 },
        { type: 'buildFail', tick: 0, slot: 1, reason: 'TAKEN', bridgeId: 'bridge-a', need: 0 },
      ]
    );
    assert.ok(summaries.every((s) => s.score > 0), 'both crossed and banked');
  },
  'open-bump-recover': (summaries, events) => {
    const first = liveOfType(events, 'bump')[0]!;
    const scattered = liveOfType(events, 'scatter').filter((s) => s.tick === first.tick && s.slot === 1)[0]!;
    const regrab = liveOfType(events, 'pickup').filter(
      (p) => p.tick > first.tick && p.slot === 1 && scattered.logs.some((l) => l.id === p.logId)
    )[0]!;
    assert.ok(regrab.tick >= first.tick + 9, 'the victim waits out the lock');
    assert.ok(summaries.every((s) => s.score > 0));
  },
  'm0-solo-bridge-path': (summaries) => {
    const solo = soloSummary('bridge-path');
    const [live] = summaries;
    assert.deepEqual(
      [live!.score, live!.bestHaul, live!.deposits, live!.bridgesBuilt],
      [solo.score, solo.bestHaul, solo.deposits, solo.bridgesBuilt]
    );
  },
};

describe('live golden replay fixtures', () => {
  it('covers every scenario', () => {
    const names = goldens.map((golden) => golden.name).sort();
    assert.deepEqual(names, Object.keys(intent).sort());
  });

  for (const golden of goldens) {
    describe(golden.name, () => {
      const manifest = manifestOf(golden);
      const frames = golden.frames.map(decodeLiveRuns);

      it('pins its manifest, rules version and frame shape', () => {
        assert.equal(golden.rulesVersion, 'bb-live-1');
        assert.equal(manifest.contentHash, golden.contentHash);
        assert.equal(computeContentHash(manifest), golden.contentHash);
        assert.ok(parseManifest(manifest).ok);
        assert.equal(frames.length, golden.players);
        assert.ok(frames.every((slot) => slot.length === SAMPLES));
      });

      it('replays to the expected summaries and final state hash', () => {
        const result = replayLiveMatch(manifest, frames);
        assert.ok(result.ok, result.ok ? '' : result.message);
        assert.deepEqual(result.summaries, golden.expectedSummaries);
        assert.equal(result.finalStateHash, golden.expectedFinalStateHash);
      });

      it('steps to the same events, keeping every invariant on every tick', () => {
        const game = createLiveGame(manifest, frames.length);
        const events: LiveEvent[] = [];
        for (let tick = 0; tick < TICKS; tick += 1) {
          const before = cloneLiveGame(game).state;
          events.push(...liveAdvance(game, frames, 1));
          assert.deepEqual(checkLiveInvariants(game, before), [], `tick ${tick}`);
        }
        assert.equal(canonicalHash(events), golden.expectedEventsHash);
        let from = 0;
        for (const key of golden.keyEvents) {
          const index = events.findIndex((event, i) => i >= from && canonicalHash(event) === canonicalHash(key));
          assert.ok(index >= 0, `key event ${JSON.stringify(key)} in order`);
          from = index + 1;
        }
        intent[golden.name]?.(golden.expectedSummaries, events, game.state);
      });
    });
  }
});
