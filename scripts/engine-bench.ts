/**
 * Measures replayRun time on the m0 fixture (the server's verification cost).
 *
 *   node --experimental-strip-types scripts/engine-bench.ts [runs=50]
 *
 * Inputs: a busy transcript (a new direction every 1-15 samples, a build
 * press on about a quarter of them) and the recorded bridge-path golden
 * route. Each replay includes frame validation, all 1,800 ticks and the
 * final state hash. Reports the first (cold, unoptimized) run separately,
 * then the median, p95 and worst over all runs including it. The spec
 * target is p95 below 200 ms.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { InputSample } from '../src/shared/contracts/engine.ts';
import type { DailyManifest } from '../src/shared/contracts/manifest.ts';
import { replayRun } from '../src/shared/game/index.ts';

const runs = Number(process.argv[2] ?? 50);
const root = new URL('..', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('content/fixtures/m0-fixture.json', root), 'utf8')) as DailyManifest;

const busy = (seed: number): InputSample[] => {
  let state = seed >>> 0;
  const next = (bound: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % bound;
  };
  const frames: InputSample[] = [];
  while (frames.length < 600) {
    const direction = next(9) === 0 ? 256 : next(256);
    const count = Math.min(1 + next(15), 600 - frames.length);
    const build = next(4) === 0;
    for (let i = 0; i < count; i += 1) frames.push({ sample: frames.length, direction, build: build && i === 0 });
  }
  return frames;
};

const golden = (name: string): InputSample[] => {
  const fixture = JSON.parse(readFileSync(new URL(`tests/fixtures/replays/${name}.json`, root), 'utf8')) as {
    frames: [number, number, number][];
  };
  const frames: InputSample[] = [];
  for (const [direction, build, count] of fixture.frames) {
    for (let i = 0; i < count; i += 1) frames.push({ sample: frames.length, direction, build: build === 1 });
  }
  return frames;
};

const measure = (label: string, frames: InputSample[]): void => {
  const times: number[] = [];
  let summary = '';
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    const result = replayRun(manifest, frames);
    times.push(performance.now() - started);
    if (!result.ok) throw new Error(`${label}: ${result.message}`);
    summary = `score ${result.summary.score}, pickups ${result.summary.pickups}, bridges ${result.summary.bridgesBuilt}`;
  }
  const first = times[0]!;
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const ms = (value: number): string => `${value.toFixed(2)} ms`;
  console.log(
    `${label.padEnd(18)} first ${ms(first)}  median ${ms(at(0.5))}  p95 ${ms(at(0.95))}  worst ${ms(sorted.at(-1)!)}  (${runs} runs; ${summary})`
  );
};

console.log(`node ${process.version}, m0 fixture ${manifest.contentHash.slice(0, 12)}`);
measure('busy seed 11', busy(11));
measure('busy seed 1', busy(1));
measure('golden bridge-path', golden('bridge-path'));
