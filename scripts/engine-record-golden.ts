/**
 * Records the engine's golden replay fixtures in tests/fixtures/replays/.
 *
 *   node --experimental-strip-types scripts/engine-record-golden.ts          # rewrite every fixture
 *   node --experimental-strip-types scripts/engine-record-golden.ts --check  # exit 1 if any would change
 *
 * Each scenario is a list of autopilot steps (walk to a tile, press build,
 * wait) that this script turns into 600 input samples by driving the real
 * engine. A fixture stores its manifest (by path or inline), the frames as
 * runs of [direction, build 0|1, count], and the expected summary, final
 * state hash, hash of the full event list and the scenario's key events.
 * tests/unit/engine-golden.test.ts replays every fixture and fails on any
 * difference, so re-record only for a deliberate rules change (which also
 * needs a new rules version and a decision-log entry).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalHash } from '../src/shared/contracts/canonical.ts';
import type { GameEvent, InputSample } from '../src/shared/contracts/engine.ts';
import { withContentHash, type DailyManifest, type ManifestBody } from '../src/shared/contracts/manifest.ts';
import { RULES, RULES_V1, Tile } from '../src/shared/contracts/rules.ts';
import { dayWindow, isoOf } from '../src/shared/contracts/time.ts';
import {
  cloneGame,
  createGame,
  replayRun,
  stepGame,
  summarizeRun,
} from '../src/shared/game/index.ts';
import type { Game } from '../src/shared/contracts/engine.ts';

const rules = RULES[RULES_V1];
const SIZE = rules.tileSize;
const N = rules.worldTiles;
const IDLE = rules.idleDirection;
const M0_PATH = 'content/fixtures/m0-fixture.json';
const root = new URL('..', import.meta.url);
const outDir = new URL('tests/fixtures/replays/', root);

// ---------------------------------------------------------------- autopilot

type Step =
  | { go: [tx: number, ty: number] }
  | { build: true }
  | { until: number }
  /** Searches for a final approach that banks exactly on the last tick. */
  | { lastTickDeposit: true };

const go = (tx: number, ty: number): Step => ({ go: [tx, ty] });
const build: Step = { build: true };
const until = (sample: number): Step => ({ until: sample });

const directionToward = (dx: number, dy: number): number => {
  const turns = Math.atan2(dy, dx) / (2 * Math.PI);
  return ((Math.round(turns * rules.directionCount) % rules.directionCount) + rules.directionCount) % rules.directionCount;
};

class Pilot {
  readonly frames: InputSample[] = [];
  readonly game: Game;

  constructor(manifest: DailyManifest) {
    this.game = createGame(manifest);
  }

  push(direction: number, pressed = false): void {
    if (this.frames.length >= rules.inputSamples) throw new Error('route runs past the end of the round');
    const frame = { sample: this.frames.length, direction, build: pressed };
    this.frames.push(frame);
    for (let i = 0; i < rules.ticksPerSample; i += 1) stepGame(this.game, i === 0 ? frame : null);
  }

  goTo(tx: number, ty: number): void {
    const x = tx * SIZE + SIZE / 2;
    const y = ty * SIZE + SIZE / 2;
    for (let guard = 0; ; guard += 1) {
      const dx = x - this.game.state.playerX;
      const dy = y - this.game.state.playerY;
      if (dx * dx + dy * dy <= 200 * 200) return; // one sample moves 384: no 2-cycle
      if (guard > 200) {
        throw new Error(`stuck going to (${tx},${ty}) at (${this.game.state.playerX},${this.game.state.playerY})`);
      }
      this.push(directionToward(dx, dy));
    }
  }

  /**
   * From here, idle until some sample w and then hold one direction d to the
   * end; picks the first (w descending, d ascending) whose only deposit in
   * that tail lands on the final tick.
   */
  lastTickDeposit(): void {
    const last = rules.durationTicks - 1;
    const idle = cloneGame(this.game);
    for (let w = rules.inputSamples - 1; w >= this.frames.length; w -= 1) {
      const atW = cloneGame(idle);
      const prefix = this.frames.length;
      for (let s = prefix; s < w; s += 1) {
        for (let i = 0; i < rules.ticksPerSample; i += 1) {
          stepGame(atW, i === 0 ? { sample: s, direction: IDLE, build: false } : null);
        }
      }
      for (let d = 0; d < rules.directionCount; d += 1) {
        const trial = cloneGame(atW);
        const deposits: number[] = [];
        for (let s = w; s < rules.inputSamples; s += 1) {
          for (let i = 0; i < rules.ticksPerSample; i += 1) {
            const events = stepGame(trial, i === 0 ? { sample: s, direction: d, build: false } : null);
            for (const event of events) if (event.type === 'deposit') deposits.push(event.tick);
          }
        }
        if (deposits.length === 1 && deposits[0] === last) {
          while (this.frames.length < w) this.push(IDLE);
          while (this.frames.length < rules.inputSamples) this.push(d);
          return;
        }
      }
    }
    throw new Error('no final approach deposits exactly on the last tick');
  }

  run(steps: readonly Step[]): InputSample[] {
    for (const step of steps) {
      if ('go' in step) this.goTo(...step.go);
      else if ('build' in step) this.push(IDLE, true);
      else if ('until' in step) while (this.frames.length < step.until) this.push(IDLE);
      else this.lastTickDeposit();
    }
    while (this.frames.length < rules.inputSamples) this.push(IDLE);
    return this.frames;
  }
}

// ---------------------------------------------------------------- maps

const loadM0 = (): DailyManifest =>
  JSON.parse(readFileSync(new URL(M0_PATH, root), 'utf8')) as DailyManifest;

/** A river with no way round and two bridges of different cost. */
const twoBridges = (): DailyManifest => {
  const tiles = new Array<number>(N * N).fill(Tile.GRASS);
  const at = (x: number, y: number): number => y * N + x;
  for (let i = 0; i < N; i += 1) {
    tiles[at(i, 0)] = Tile.TREE;
    tiles[at(i, N - 1)] = Tile.TREE;
    tiles[at(0, i)] = Tile.TREE;
    tiles[at(N - 1, i)] = Tile.TREE;
    tiles[at(11, i)] = Tile.WATER;
    tiles[at(12, i)] = Tile.WATER;
  }
  for (const [x, y] of [[8, 3], [14, 10], [20, 13], [3, 19]] as const) tiles[at(x, y)] = Tile.ROCK;
  const center = (x: number, y: number) => ({ positionX: x * SIZE + SIZE / 2, positionY: y * SIZE + SIZE / 2 });
  const logAt = (id: string, x: number, y: number) => ({ id, ...center(x, y) });
  const window = dayWindow('2026-12-04');
  const body: ManifestBody = {
    schemaVersion: 1,
    challengeId: 'engine-golden-two-bridges',
    dailyNumber: 1,
    dayKey: '2026-12-04',
    title: 'Two Bridges',
    description: 'Engine golden map: a cheap south bridge and a dear north one over a river with no way round.',
    templateId: 'engine-golden',
    templateVersion: 1,
    generatorVersion: 'engine-golden-1',
    rulesVersion: RULES_V1,
    seed: 2,
    opensAt: isoOf(window.opensAt),
    closesAt: isoOf(window.closesAt),
    durationTicks: 1800,
    world: { widthTiles: 24, heightTiles: 24, tileSizeUnits: 1024, tiles },
    playerStart: center(5, 13),
    lodge: { ...center(5, 11), bankRadius: rules.bankRadius },
    logs: [
      logAt('log-w1', 3, 9),
      logAt('log-w2', 4, 12),
      logAt('log-w3', 7, 10),
      logAt('log-w4', 8, 13),
      logAt('log-w5', 6, 15),
      logAt('log-w6', 3, 15),
      logAt('log-e01', 15, 15),
      logAt('log-e02', 17, 17),
      logAt('log-e03', 18, 14),
      logAt('log-e04', 16, 12),
      logAt('log-e05', 19, 10),
      logAt('log-e06', 17, 8),
      logAt('log-e07', 15, 7),
      logAt('log-e08', 18, 4),
      logAt('log-e09', 20, 6),
      logAt('log-e10', 16, 3),
    ],
    bridges: [
      { id: 'bridge-south', cost: 2, cells: [at(11, 16), at(12, 16)], anchors: [center(10, 16), center(13, 16)] },
      { id: 'bridge-north', cost: 4, cells: [at(11, 5), at(12, 5)], anchors: [center(10, 5), center(13, 5)] },
    ],
  };
  return withContentHash(body);
};

// ---------------------------------------------------------------- scenarios

type Scenario = {
  name: string;
  description: string;
  manifest: { path: string } | { inline: DailyManifest };
  steps: Step[];
  keyEvents: (event: GameEvent) => boolean;
};

const scenarios: Scenario[] = [
  {
    name: 'basic-banking',
    description: 'Three trips from the m0 lodge, banking 3, 5 and 1 logs without building.',
    manifest: { path: M0_PATH },
    steps: [
      go(6, 14), go(4, 15), go(2, 14), go(5, 9),
      go(4, 6), go(3, 4), go(5, 3), go(7, 4), go(8, 5), go(5, 9),
      go(8, 16), go(5, 9),
    ],
    keyEvents: (event) => event.type === 'deposit',
  },
  {
    name: 'bridge-path',
    description: 'Five west logs, build the m0 bridge with three, cross twice to the east grove and bank.',
    manifest: { path: M0_PATH },
    steps: [
      go(4, 6), go(3, 4), go(5, 3), go(7, 4), go(8, 5), go(10, 8), build,
      go(13, 8), go(15, 8), go(16, 7), go(16, 5), go(15, 4), go(17, 4), go(19, 5), go(18, 6), go(21, 7), go(20, 8),
      go(17, 9), go(13, 8), go(10, 8), go(5, 9),
      go(10, 8), go(13, 8), go(16, 10), go(18, 10), go(19, 11), go(17, 9), go(13, 8), go(10, 8), go(5, 9),
    ],
    keyEvents: (event) => event.type === 'buildStart' || event.type === 'bridgeOpen' || event.type === 'deposit',
  },
  {
    name: 'insufficient-resources',
    description: 'Two logs: a build press far from the anchor, one at the anchor a log short, then bank both.',
    manifest: { path: M0_PATH },
    steps: [go(4, 6), go(8, 5), build, go(10, 8), build, go(5, 9)],
    keyEvents: (event) => event.type === 'buildFail' || event.type === 'deposit',
  },
  {
    name: 'full-capacity',
    description: 'The long way round the river to the east grove: fill to 12, walk over a log while full, bank 12.',
    manifest: { path: M0_PATH },
    steps: [
      go(5, 17), go(10, 18), go(14, 18), go(17, 17), go(17, 12),
      go(19, 11), go(18, 10), go(16, 10), go(17, 9), go(15, 8), go(16, 7), go(18, 6), go(20, 8), go(21, 7),
      go(19, 5), go(17, 4), go(16, 5), go(15, 4),
      go(15, 9), go(17, 12), go(17, 17), go(14, 18), go(10, 18), go(5, 17), go(5, 9),
    ],
    keyEvents: (event) =>
      event.type === 'capacityReached' || event.type === 'deposit' || (event.type === 'pickup' && event.carried === 12),
  },
  {
    name: 'final-tick-deposit',
    description: 'Collect two logs, wait west of the lodge and arrive so the deposit lands on tick 1799.',
    manifest: { path: M0_PATH },
    steps: [go(6, 14), go(4, 15), go(2, 9), { lastTickDeposit: true }],
    keyEvents: (event) => event.type === 'deposit' || event.type === 'finished',
  },
  {
    name: 'construction-at-timeout',
    description: 'Bank two, carry three to the m0 bridge and start it on sample 597: still building at the end.',
    manifest: { path: M0_PATH },
    steps: [go(6, 14), go(4, 15), go(5, 9), go(4, 6), go(3, 4), go(7, 4), go(10, 8), until(597), build],
    keyEvents: (event) => event.type === 'buildStart' || event.type === 'deposit' || event.type === 'finished',
  },
  {
    name: 'two-bridges',
    description: 'Inline map: build the cheap south bridge from the west, the dear north one from the east, bank twice.',
    manifest: { inline: twoBridges() },
    steps: [
      go(4, 12), go(3, 9), go(7, 10), go(8, 13), go(6, 15), go(3, 15), go(10, 16), build,
      go(13, 16), go(15, 15), go(17, 17), go(18, 14), go(16, 12), go(19, 10), go(17, 8), go(15, 7), go(13, 5), build,
      go(10, 5), go(5, 11),
      go(10, 5), go(13, 5), go(18, 4), go(20, 6), go(16, 3), go(13, 5), go(10, 5), go(5, 11),
    ],
    keyEvents: (event) => event.type === 'buildStart' || event.type === 'bridgeOpen' || event.type === 'deposit',
  },
];

// ---------------------------------------------------------------- output

const encodeRuns = (frames: readonly InputSample[]): [number, number, number][] => {
  const runs: [number, number, number][] = [];
  for (const frame of frames) {
    const last = runs.at(-1);
    const build = frame.build ? 1 : 0;
    if (last !== undefined && last[0] === frame.direction && last[1] === build) last[2] += 1;
    else runs.push([frame.direction, build, 1]);
  }
  return runs;
};

/** JSON with one line per run, per event and per row of 24 tiles. */
const print = (value: unknown, indent = ''): string => {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => typeof item !== 'object' || item === null)) {
      if (value.length <= N) return JSON.stringify(value).replace(/,/g, ', ');
      const rows: string[] = [];
      for (let i = 0; i < value.length; i += N) rows.push(value.slice(i, i + N).join(', '));
      return `[\n${rows.map((row) => `${inner}${row}`).join(',\n')}\n${indent}]`;
    }
    const compact = value.every((item) => JSON.stringify(item).length <= 100);
    const items = value.map((item) => (compact ? JSON.stringify(item).replace(/,(?=["[{\d-])/g, ', ').replace(/":/g, '": ') : print(item, inner)));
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
  const frames = new Pilot(manifest).run(scenario.steps);
  const game = createGame(manifest);
  const events: GameEvent[] = [];
  for (let tick = 0; tick < rules.durationTicks; tick += 1) {
    events.push(...stepGame(game, tick % 3 === 0 ? frames[tick / 3]! : null));
  }
  const summary = summarizeRun(game);
  const replay = replayRun(manifest, frames);
  if (!replay.ok || canonicalHash(replay.summary) !== canonicalHash(summary)) {
    throw new Error(`${scenario.name}: replayRun disagrees with incremental play`);
  }
  const fixture = {
    name: scenario.name,
    description: scenario.description,
    rulesVersion: manifest.rulesVersion,
    contentHash: manifest.contentHash,
    manifest: scenario.manifest,
    frames: encodeRuns(frames),
    expectedSummary: summary,
    expectedFinalStateHash: summary.finalStateHash,
    expectedEventsHash: canonicalHash(events),
    keyEvents: events.filter(scenario.keyEvents),
  };
  const { finalStateHash: _hash, rulesVersion: _rules, contentHash: _content, ...shown } = summary;
  return {
    file: `${scenario.name}.json`,
    text: `${print(fixture)}\n`,
    line: `${scenario.name.padEnd(24)} ${JSON.stringify(shown)} ${summary.finalStateHash.slice(0, 12)}`,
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
  const url = new URL(file, outDir);
  const differs = readIfPresent(url) !== text;
  if (differs) changed += 1;
  if (!check && differs) writeFileSync(url, text);
  console.log(`${differs ? (check ? 'DIFF ' : 'wrote') : 'same '} ${line}`);
}
if (check && changed > 0) {
  console.error(`${changed} golden fixture(s) differ from the current engine`);
  process.exit(1);
}
