/**
 * Golden replay fixtures (ACCEPTANCE "Engine cases"): basic banking, the
 * bridge paths, insufficient resources, full capacity, final-tick deposit
 * and construction at timeout. Each fixture pins the rules version, content
 * hash, manifest, frames, summary, final state hash and a hash of the whole
 * event list, so any engine change that alters a result fails here.
 * Re-record only for a deliberate rules change: scripts/engine-record-golden.ts.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import type { GameEvent, GameState, RunSummary } from '../../src/shared/contracts/engine.ts';
import { computeContentHash, parseManifest, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { RULES_V1 } from '../../src/shared/contracts/rules.ts';
import {
  checkInvariants,
  cloneGame,
  createGame,
  replayRun,
  stepGame,
} from '../../src/shared/game/index.ts';
import { SAMPLES, TICKS, decodeRuns, ofType, repoPath, type SampleRun } from '../fixtures/replays/support.ts';

type Golden = {
  name: string;
  description: string;
  rulesVersion: string;
  contentHash: string;
  manifest: { path: string } | { inline: DailyManifest };
  frames: SampleRun[];
  expectedSummary: RunSummary;
  expectedFinalStateHash: string;
  expectedEventsHash: string;
  keyEvents: GameEvent[];
};

const dir = repoPath('tests/fixtures/replays/');
const goldens: Golden[] = readdirSync(dir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Golden);

const manifestOf = (golden: Golden): DailyManifest =>
  'path' in golden.manifest
    ? (JSON.parse(readFileSync(repoPath(golden.manifest.path), 'utf8')) as DailyManifest)
    : golden.manifest.inline;

/** What each fixture must still demonstrate, beyond matching its hashes. */
const intent: Record<string, (summary: RunSummary, events: GameEvent[], state: GameState) => void> = {
  'basic-banking': (summary) => {
    assert.equal(summary.bridgesBuilt, 0);
    assert.ok(summary.deposits >= 2 && summary.score > 0);
  },
  'bridge-path': (summary, events) => {
    assert.equal(summary.bridgesBuilt, 1);
    const opened = ofType(events, 'bridgeOpen')[0]!;
    assert.ok(ofType(events, 'deposit').some((deposit) => deposit.tick > opened.tick && deposit.count > 3));
  },
  'two-bridges': (summary) => {
    assert.equal(summary.bridgesBuilt, 2);
    assert.equal(summary.spentLogs, 6);
  },
  'insufficient-resources': (summary, events) => {
    assert.deepEqual(
      ofType(events, 'buildFail').map((event) => event.reason),
      ['MOVE_CLOSER', 'NEED_LOGS']
    );
    assert.equal(summary.spentLogs, 0);
  },
  'full-capacity': (summary, events, state) => {
    assert.equal(ofType(events, 'capacityReached').length, 1);
    assert.equal(summary.bestHaul, 12);
    assert.ok(state.worldLogs.length > 0, 'logs passed while full stay on the map');
  },
  'final-tick-deposit': (summary, events) => {
    assert.equal(summary.firstDepositTick, TICKS - 1);
    assert.deepEqual(events.slice(-2).map((event) => [event.type, event.tick]), [
      ['deposit', TICKS - 1],
      ['finished', TICKS - 1],
    ]);
  },
  'construction-at-timeout': (summary, events, state) => {
    assert.equal(ofType(events, 'bridgeOpen').length, 0);
    assert.equal(summary.bridgesBuilt, 0);
    assert.ok(summary.spentLogs > 0);
    assert.notEqual(state.construction, null);
    assert.ok(Object.values(state.bridges).includes('BUILDING'));
  },
};

describe('golden replay fixtures', () => {
  it('covers every required scenario', () => {
    const names = goldens.map((golden) => golden.name);
    for (const name of Object.keys(intent)) assert.ok(names.includes(name), `missing ${name}.json`);
    assert.deepEqual([...new Set(names)].sort(), [...names].sort(), 'names are unique');
  });

  for (const golden of goldens) {
    describe(golden.name, () => {
      const manifest = manifestOf(golden);
      const frames = decodeRuns(golden.frames);

      it('pins its manifest by rules version and content hash', () => {
        assert.equal(golden.rulesVersion, RULES_V1);
        assert.equal(manifest.rulesVersion, golden.rulesVersion);
        assert.equal(manifest.contentHash, golden.contentHash);
        assert.equal(computeContentHash(manifest), golden.contentHash);
        assert.ok(parseManifest(manifest).ok);
        assert.equal(frames.length, SAMPLES);
      });

      it('replays to the expected summary and final state hash', () => {
        const result = replayRun(manifest, frames);
        assert.ok(result.ok, result.ok ? '' : result.message);
        assert.deepEqual(result.summary, golden.expectedSummary);
        assert.equal(result.summary.finalStateHash, golden.expectedFinalStateHash);
      });

      it('steps to the same events, keeping every invariant on every tick', () => {
        const game = createGame(manifest);
        const events: GameEvent[] = [];
        for (let tick = 0; tick < TICKS; tick += 1) {
          const before = cloneGame(game).state;
          events.push(...stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null));
          assert.deepEqual(checkInvariants(game, before), [], `tick ${tick}`);
        }
        assert.equal(canonicalHash(events), golden.expectedEventsHash);
        let from = 0;
        for (const key of golden.keyEvents) {
          const index = events.findIndex((event, i) => i >= from && canonicalHash(event) === canonicalHash(key));
          assert.ok(index >= 0, `key event ${JSON.stringify(key)} in order`);
          from = index + 1;
        }
        intent[golden.name]?.(golden.expectedSummary, events, game.state);
      });
    });
  }
});
