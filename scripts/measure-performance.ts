/**
 * measure-performance: records observed numbers for ACCEPTANCE "Performance
 * and storage targets". Targets are not results; this prints what this
 * machine measured, for docs/PERFORMANCE.md.
 *
 *   npm run build && node --experimental-strip-types scripts/measure-performance.ts
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createApp } from '../src/server/app.ts';
import { createTestPlatform } from '../src/server/platform/fakes.ts';
import { runAutopilot } from '../src/shared/challenges/autopilot.ts';
import { strategiesFor } from '../src/shared/challenges/routes.ts';
import { RULES_V1, dayStartMs, parseManifest, postDataFor, withContentHash, type DailyManifest } from '../src/shared/contracts/index.ts';
import { Keys } from '../src/shared/contracts/storage.ts';
import { verifyTranscript } from '../src/server/services/verify.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const pct = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};
const ms = (n: number): string => `${n.toFixed(2)} ms`;
const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;

// 1. Client bundles (raw and gzip).
console.log('## Client bundles (dist/client)\n');
console.log('| File | Raw | Gzip |\n| --- | ---: | ---: |');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
for (const file of walk(join(root, 'dist/client')).filter((f) => /\.(js|css|html)$/.test(f)).sort()) {
  const bytes = readFileSync(file);
  console.log(`| ${file.slice(join(root, 'dist/client').length + 1)} | ${kb(bytes.length)} | ${kb(gzipSync(bytes).length)} |`);
}
const server = readFileSync(join(root, 'dist/server/index.cjs'));
console.log(`\nServer bundle: ${kb(server.length)} raw, ${kb(gzipSync(server).length)} gzip.\n`);

// 2. Replay verification on every daily with its busiest route.
console.log('## Replay verification (server verifyTranscript: replay + invariants + bounds), 200 runs each\n');
console.log('| Manifest | Logs | Route | Score | Transcript JSON | p50 | p95 | max |\n| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |');
const dailies = readdirSync(join(root, 'content/dailies')).filter((f) => f.endsWith('.json')).sort();
let worstP95 = 0;
for (const file of dailies) {
  const parsed = parseManifest(JSON.parse(readFileSync(join(root, 'content/dailies', file), 'utf8')));
  if (!parsed.ok) throw new Error(`${file} invalid`);
  const manifest = parsed.value;
  const runs = strategiesFor(manifest).map((plan) => runAutopilot(manifest, plan));
  const busiest = runs.reduce((a, b) => (b.summary.pickups + b.summary.deposits > a.summary.pickups + a.summary.deposits ? b : a));
  const frames = busiest.frames;
  const samples: number[] = [];
  for (let i = 0; i < 200; i += 1) {
    const t0 = performance.now();
    const result = verifyTranscript(manifest, manifest, frames);
    samples.push(performance.now() - t0);
    if (!result.ok) throw new Error(`verification failed for ${file}`);
  }
  worstP95 = Math.max(worstP95, pct(samples, 95));
  const bytes = JSON.stringify({ runId: 'x'.repeat(24), contentHash: manifest.contentHash, rulesVersion: RULES_V1, frames }).length;
  console.log(
    `| ${file.replace('.json', '')} | ${manifest.logs.length} | ${busiest.plan.name} | ${busiest.summary.score} | ${kb(bytes)} | ${ms(pct(samples, 50))} | ${ms(pct(samples, 95))} | ${ms(Math.max(...samples))} |`
  );
}
console.log(`\nWorst p95 across dailies: ${ms(worstP95)} (target: below 200 ms).\n`);

// 3. Full submit request through the Hono app on the in-memory platform.
console.log('## Submit request through the server (in-memory Redis, not real Devvit latency)\n');
const raw = JSON.parse(readFileSync(join(root, 'content/dailies', dailies[0]!), 'utf8')) as DailyManifest;
const now = Date.parse('2026-12-05T06:00:00.000Z');
const p = createTestPlatform(now);
const manifest = withContentHash({ ...raw, contentHash: undefined } as never);
await p.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify({ manifest, frozenAt: dayStartMs(manifest.dayKey), voided: null }));
await p.redis.hSet(Keys.dayChallenge(), { [manifest.dayKey]: manifest.challengeId });
await p.redis.set(
  Keys.post('t3_perf'),
  JSON.stringify({ postId: 't3_perf', dayKey: manifest.dayKey, challengeId: manifest.challengeId, contentHash: manifest.contentHash, rulesVersion: manifest.rulesVersion, canonical: true, removedAt: null })
);
const app = createApp(p);
const route = runAutopilot(manifest, strategiesFor(manifest)[0]!);
const times: number[] = [];
let storageBytes = 0;
for (let i = 0; i < 100; i += 1) {
  p.as({ userId: `t2_perf${i}`, username: `perf${i}`, postId: 't3_perf', postData: postDataFor(manifest) });
  const start = (await (await app.request('/api/runs/start', { method: 'POST', body: '{}' })).json()) as { runId: string; finishAt: string };
  p.clock.set(Date.parse(start.finishAt));
  const body = JSON.stringify({ runId: start.runId, contentHash: manifest.contentHash, rulesVersion: RULES_V1, frames: route.frames });
  const t0 = performance.now();
  const response = await app.request('/api/runs/submit', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  times.push(performance.now() - t0);
  if (response.status !== 200) throw new Error(`submit ${response.status}: ${await response.text()}`);
  p.clock.advance(1_000);
}
for (const key of p.redis.controls.keys('bb:v1:')) {
  const value = (await p.redis.get(key).catch(() => undefined)) ?? JSON.stringify(await p.redis.hGetAll(key).catch(() => ({})));
  storageBytes += key.length + value.length;
}
console.log(`Submit (validate + replay + invariants + accept transaction): p50 ${ms(pct(times, 50))}, p95 ${ms(pct(times, 95))}, max ${ms(Math.max(...times))} over 100 players.`);
console.log(`Stored after 100 accepted players (approximate string bytes of keys + values, sorted sets excluded): ${kb(storageBytes)} (${(storageBytes / 100).toFixed(0)} bytes per player-day).`);
