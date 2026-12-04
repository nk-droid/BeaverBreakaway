/**
 * Records the bb-live-1 golden fixtures in this directory.
 *
 *   node --experimental-strip-types tests/fixtures/replays-live/record.ts          # rewrite every fixture
 *   node --experimental-strip-types tests/fixtures/replays-live/record.ts --check  # exit 1 if any would change
 *
 * Scenarios are per-slot autopilot plans (walk to a tile, press build, wait
 * for a sample or for a bridge to open) turned into 600 samples per slot by
 * driving the real live engine, or fixed scripts. A fixture stores its
 * manifest (by path or inline), the frames as runs of [direction or -1 for
 * a missing sample, build 0|1, count] per slot, and the expected per-slot
 * summaries, final state hash, a hash of the whole event list and the key
 * events. tests/unit/engine-live-golden.test.ts replays every fixture and
 * fails on any difference; re-record only for a deliberate rules change.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalHash } from '../../../src/shared/contracts/canonical.ts';
import type { InputSample } from '../../../src/shared/contracts/engine.ts';
import type { LiveEvent, LiveGame } from '../../../src/shared/contracts/live.ts';
import type { BridgeSpec, DailyManifest } from '../../../src/shared/contracts/manifest.ts';
import { Compass } from '../../../src/shared/contracts/rules.ts';
import { createLiveGame, replayLiveMatch, stepLiveGame } from '../../../src/shared/game/live/index.ts';
import { M0_PATH, SAMPLES, TICKS, busyScript, cell, center, decodeRuns, loadM0, log, makeManifest, repoPath } from '../replays/support.ts';
import { encodeLiveRuns, liveAdvance, type SlotFrames } from './support.ts';

// ---------------------------------------------------------------- autopilot

type Step =
  | { go: [tx: number, ty: number] }
  | { build: true }
  | { until: number }
  | { waitOpen: string }
  | { hold: [direction: number, samples: number] };
const go = (tx: number, ty: number): Step => ({ go: [tx, ty] });
const build: Step = { build: true };
const until = (sample: number): Step => ({ until: sample });
const waitOpen = (bridgeId: string): Step => ({ waitOpen: bridgeId });
const hold = (direction: number, samples: number): Step => ({ hold: [direction, samples] });

const toward = (dx: number, dy: number): number => {
  const index = Math.round((Math.atan2(dy, dx) / (2 * Math.PI)) * 256);
  return ((index % 256) + 256) % 256;
};

/** Drives every slot's plan at once; each sample's frames come from the live state. */
const pilot = (manifest: DailyManifest, plans: readonly (readonly Step[])[]): SlotFrames[] => {
  const game: LiveGame = createLiveGame(manifest, plans.length);
  const frames: (InputSample | null)[][] = plans.map(() => []);
  const cursor = plans.map(() => 0);
  const since = plans.map(() => 0);
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const samples = plans.map((plan, slot) => {
      const beaver = game.state.beavers[slot]!;
      for (;;) {
        const step = plan[cursor[slot]!];
        const idle = { sample, direction: 256, build: false };
        if (step === undefined) return idle;
        const next = (): void => {
          cursor[slot]! += 1;
          since[slot] = sample;
        };
        if ('until' in step) {
          if (sample < step.until) return idle;
          next();
        } else if ('waitOpen' in step) {
          if (game.state.bridges[step.waitOpen] !== 'OPEN') return idle;
          next();
        } else if ('hold' in step) {
          if (sample - since[slot]! < step.hold[1]) return { sample, direction: step.hold[0], build: false };
          next();
        } else if ('build' in step) {
          next();
          return { sample, direction: 256, build: true };
        } else {
          const dx = step.go[0] * 1024 + 512 - beaver.playerX;
          const dy = step.go[1] * 1024 + 512 - beaver.playerY;
          if (dx * dx + dy * dy <= 200 * 200) {
            next();
            continue;
          }
          if (sample - since[slot]! > 250) throw new Error(`slot ${slot} stuck going to (${step.go.join(',')})`);
          return { sample, direction: toward(dx, dy), build: false };
        }
      }
    });
    samples.forEach((frame, slot) => frames[slot]!.push(frame));
    for (let i = 0; i < 3; i += 1) stepLiveGame(game, i === 0 ? samples : []);
  }
  return frames;
};

// ---------------------------------------------------------------- maps and scripts

const riverBridge: BridgeSpec = { id: 'bridge-a', cost: 3, cells: [cell(8, 5), cell(9, 5)], anchors: [center(7, 5), center(10, 5)] };
const riverMap = (): DailyManifest =>
  makeManifest({
    rows: Array.from({ length: 24 }, () => '........~~'),
    start: center(7, 5),
    lodge: center(3, 12),
    bridges: [riverBridge],
    logs: [
      ...['a-1', 'a-2', 'a-3'].map((id) => log(id, center(7, 5))),
      ...['b-1', 'b-2', 'b-3'].map((id) => log(id, center(7, 6))),
      ...['e-1', 'e-2', 'e-3', 'e-4'].map((id, i) => log(id, center(13 + i, 4 + i))),
    ],
  });

const openMap = (): DailyManifest =>
  makeManifest({
    start: center(10, 10),
    lodge: center(4, 15),
    logs: [
      ...['a-1', 'a-2', 'a-3', 'a-4', 'a-5'].map((id) => log(id, center(10, 10))),
      ...['b-1', 'b-2'].map((id) => log(id, center(11, 10))),
    ],
  });

/** Busy frames with some samples missing (null), as a flaky connection would leave them. */
const busyLive = (players: number, seed: number): SlotFrames[] =>
  Array.from({ length: players }, (_, slot) =>
    busyScript(seed * 100 + slot).map((frame, i) => ((i * 7 + slot * 13) % 23 === 0 ? null : frame))
  );

const soloGoldenFrames = (name: string): InputSample[] =>
  decodeRuns((JSON.parse(readFileSync(repoPath(`tests/fixtures/replays/${name}.json`), 'utf8')) as { frames: [number, number, number][] }).frames);

// ---------------------------------------------------------------- scenarios

type Scenario = {
  name: string;
  description: string;
  manifest: { path: string } | { inline: DailyManifest };
  frames: () => SlotFrames[];
  keyEvents: (event: LiveEvent) => boolean;
};

const notPickup = (event: LiveEvent): boolean => event.type !== 'pickup' && event.type !== 'buildFail';

const scenarios: Scenario[] = [
  {
    name: 'm0-eight-busy',
    description: 'Eight busy players on m0 with some samples missing: bumps, scatters, races and deposits.',
    manifest: { path: M0_PATH },
    frames: () => busyLive(8, 7),
    keyEvents: (event) => event.type === 'bump' || event.type === 'scatter' || event.type === 'deposit' || event.type === 'finished',
  },
  {
    name: 'm0-shared-bridge',
    description: 'Slot 0 gathers west logs and builds the m0 bridge; slot 1 waits for it to open, crosses and both bank east logs.',
    manifest: { path: M0_PATH },
    frames: () =>
      pilot(loadM0(), [
        [go(4, 6), go(3, 4), go(5, 3), go(7, 4), go(8, 5), go(10, 8), build, go(13, 8), go(15, 8), go(16, 7), go(16, 5), go(15, 4), go(17, 4), go(13, 8), go(10, 8), go(5, 9)],
        [until(20), go(8, 9), waitOpen('bridge-mid'), go(10, 8), go(13, 8), go(16, 10), go(18, 10), go(19, 11), go(17, 9), go(20, 8), go(13, 8), go(10, 8), go(5, 9)],
      ]),
    keyEvents: notPickup,
  },
  {
    name: 'm0-west-contest',
    description: 'Two players sweep the m0 west bank in opposite orders, bump into each other and bank what they keep.',
    manifest: { path: M0_PATH },
    frames: () =>
      pilot(loadM0(), [
        [go(4, 6), go(3, 4), go(5, 3), go(7, 4), go(8, 5), go(5, 9), go(2, 14), go(4, 15), go(6, 14), go(8, 16), go(5, 9)],
        [go(8, 5), go(7, 4), go(5, 3), go(3, 4), go(4, 6), go(5, 9), go(8, 16), go(6, 14), go(4, 15), go(2, 14), go(5, 9)],
      ]),
    keyEvents: notPickup,
  },
  {
    name: 'river-two-builders',
    description: 'Inline river map: both press at one bridge on tick 0; slot 0 builds it, slot 1 gets TAKEN, then each crosses in turn, collects and banks.',
    manifest: { inline: riverMap() },
    frames: () =>
      pilot(riverMap(), [
        [build, waitOpen('bridge-a'), go(10, 5), go(13, 4), go(14, 5), go(10, 5), go(7, 5), go(6, 4), go(3, 12)],
        [build, waitOpen('bridge-a'), until(110), go(7, 5), go(10, 5), go(15, 6), go(16, 7), go(10, 5), go(7, 5), go(3, 12)],
      ]),
    keyEvents: (event) => event.type !== 'pickup',
  },
  {
    name: 'open-bump-recover',
    description: 'Inline open map: a head-on bump scatters both trains; the victim takes its log back when the lock ends; both gather and bank.',
    manifest: { inline: openMap() },
    frames: () =>
      pilot(openMap(), [
        [hold(Compass.E, 2), until(5), go(10, 9), go(10, 11), go(4, 15)],
        [hold(256, 2), hold(Compass.NE, 4), go(12, 11), go(11, 8), go(12, 9), go(4, 14)],
      ]),
    keyEvents: notPickup,
  },
  {
    name: 'm0-solo-bridge-path',
    description: 'The solo bridge-path golden frames played as a one-beaver live match: identical to bb-rules-1.',
    manifest: { path: M0_PATH },
    frames: () => [soloGoldenFrames('bridge-path')],
    keyEvents: (event) => event.type === 'buildStart' || event.type === 'bridgeOpen' || event.type === 'deposit',
  },
];

// ---------------------------------------------------------------- output

/** JSON with one line per run, per event and per row of 24 tiles. */
const print = (value: unknown, indent = ''): string => {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => typeof item !== 'object' || item === null)) {
      if (value.length <= 24) return JSON.stringify(value).replace(/,/g, ', ');
      const rows: string[] = [];
      for (let i = 0; i < value.length; i += 24) rows.push(value.slice(i, i + 24).join(', '));
      return `[\n${rows.map((row) => `${inner}${row}`).join(',\n')}\n${indent}]`;
    }
    const compact = value.every((item) => JSON.stringify(item).length <= 110);
    const items = value.map((item) =>
      compact ? JSON.stringify(item).replace(/,(?=["[{\d-])/g, ', ').replace(/":/g, '": ') : print(item, inner)
    );
    return `[\n${items.map((item) => `${inner}${item}`).join(',\n')}\n${indent}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${print(v, inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
};

const record = (scenario: Scenario): { file: string; text: string; line: string } => {
  const manifest = 'path' in scenario.manifest ? loadM0() : scenario.manifest.inline;
  const frames = scenario.frames();
  const game = createLiveGame(manifest, frames.length);
  const events = liveAdvance(game, frames, TICKS);
  const replay = replayLiveMatch(manifest, frames);
  if (!replay.ok || replay.finalStateHash !== canonicalHash(game.state)) {
    throw new Error(`${scenario.name}: replayLiveMatch disagrees with incremental play`);
  }
  const fixture = {
    name: scenario.name,
    description: scenario.description,
    rulesVersion: game.state.rulesVersion,
    contentHash: manifest.contentHash,
    manifest: scenario.manifest,
    players: frames.length,
    frames: frames.map(encodeLiveRuns),
    expectedSummaries: replay.summaries,
    expectedFinalStateHash: replay.finalStateHash,
    expectedEventsHash: canonicalHash(events),
    keyEvents: events.filter(scenario.keyEvents),
  };
  const scores = replay.summaries.map((s) => `${s.score}/${s.bumps}b/${s.logsLost}l/${s.bridgesBuilt}B`).join(' ');
  return {
    file: `${scenario.name}.json`,
    text: `${print(fixture)}\n`,
    line: `${scenario.name.padEnd(22)} ${scores} ${replay.finalStateHash.slice(0, 12)}`,
  };
};

const readIfPresent = (url: URL): string | null => {
  try {
    return readFileSync(url, 'utf8');
  } catch {
    return null;
  }
};

const check = process.argv.includes('--check');
let changed = 0;
for (const scenario of scenarios) {
  const { file, text, line } = record(scenario);
  const url = new URL(file, import.meta.url);
  const differs = readIfPresent(url) !== text;
  if (differs) changed += 1;
  if (!check && differs) writeFileSync(url, text);
  console.log(`${differs ? (check ? 'DIFF ' : 'wrote') : 'same '} ${line}`);
}
if (check && changed > 0) {
  console.error(`${changed} live golden fixture(s) differ from the current engine`);
  process.exit(1);
}
