/**
 * content-estimate: a quick tile-level balance estimate for challenge
 * templates or manifests while authoring. It is NOT the engine and its
 * scores are not route results: travel costs 8 ticks per orthogonal tile and
 * 11 per diagonal one, a log is collected on entering its tile, a deposit
 * happens on entering the lodge tile or an orthogonal neighbour, and a build
 * on reaching an anchor tile (plus 15 ticks).
 *
 * It overstates travel (the real beaver collects from 0.7 tiles away and
 * banks from 1.1), so maps that look time-bound here can run out of logs in
 * the engine. Judge balance with `npm run simulate:content`, which plays the
 * strategies through the real engine and writes docs/content-review.md.
 *
 *   node --experimental-strip-types scripts/content-estimate.ts [file.json ...]
 *
 * With no arguments it estimates every template in content/templates
 * (materialized for 2026-12-05). Strategies: never build; each bridge at the
 * first chance or once 10, 20 or 30 seconds have passed; each ordered pair
 * with the second bridge at its first chance or delayed; all three in order.
 * Collection is greedy: each trip starts with the log that gives the best
 * logs-per-tick rate (filling up by nearest neighbour) and still banks in time.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DailyManifest, Position } from '../src/shared/contracts/manifest.ts';
import { RULES, isWalkableTile } from '../src/shared/contracts/rules.ts';
import { materialize } from '../src/shared/challenges/materialize.ts';
import { parseTemplate } from '../src/shared/challenges/template.ts';

const ORTHOGONAL = 8;
const DIAGONAL = 11;
const UNREACHABLE = 1e9;

type Build = { id: string; afterSeconds: number };
type Plan = { label: string; builds: Build[] };
type Outcome = { label: string; score: number; spent: number; firstDeposit: number | null; left: number; skipped: string[] };

const load = (path: string): DailyManifest => {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (!('map' in raw)) return raw as unknown as DailyManifest;
  const parsed = parseTemplate(raw);
  if (!parsed.ok) throw new Error(`${path}: ${JSON.stringify(parsed.errors)}`);
  return materialize(parsed.value, { dayKey: '2026-12-05', dailyNumber: 1 });
};

const estimate = (manifest: DailyManifest, plan: Plan): Outcome => {
  const rules = RULES[manifest.rulesVersion];
  const side = rules.worldTiles;
  const end = rules.durationTicks;
  const tileOf = (p: Position): number =>
    Math.floor(p.positionY / rules.tileSize) * side + Math.floor(p.positionX / rules.tileSize);
  const bridgeOf = new Map<number, string>();
  for (const bridge of manifest.bridges) for (const cell of bridge.cells) bridgeOf.set(cell, bridge.id);
  const open = new Set<string>();
  const passable = (i: number): boolean =>
    isWalkableTile(manifest.world.tiles[i]!) || (bridgeOf.has(i) && open.has(bridgeOf.get(i)!));

  const cache = new Map<string, Float64Array>();
  const from = (source: number): Float64Array => {
    const key = `${[...open].sort().join(',')}|${source}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const dist = new Float64Array(side * side).fill(UNREACHABLE);
    const done = new Uint8Array(side * side);
    dist[source] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < side * side; i += 1) if (!done[i] && dist[i]! < UNREACHABLE && (u < 0 || dist[i]! < dist[u]!)) u = i;
      if (u < 0) break;
      done[u] = 1;
      const ux = u % side;
      const uy = Math.floor(u / side);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = ux + dx;
          const ny = uy + dy;
          if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx >= side || ny >= side) continue;
          const v = ny * side + nx;
          if (!passable(v)) continue;
          if (dx !== 0 && dy !== 0 && (!passable(uy * side + nx) || !passable(ny * side + ux))) continue;
          const cost = dist[u]! + (dx !== 0 && dy !== 0 ? DIAGONAL : ORTHOGONAL);
          if (cost < dist[v]!) dist[v] = cost;
        }
      }
    }
    cache.set(key, dist);
    return dist;
  };

  const lodge = tileOf(manifest.lodge);
  const bankTiles = [lodge, lodge - 1, lodge + 1, lodge - side, lodge + side].filter(
    (t) => t >= 0 && t < side * side && Math.abs((t % side) - (lodge % side)) + Math.abs(Math.floor(t / side) - Math.floor(lodge / side)) <= 1
  );
  const toBank = (at: number): [number, number] => {
    const dist = from(at);
    let best: [number, number] = [UNREACHABLE, lodge];
    for (const tile of bankTiles) if (dist[tile]! < best[0]) best = [dist[tile]!, tile];
    return best;
  };
  const logTile = new Map(manifest.logs.map((log) => [log.id, tileOf(log)]));
  const remaining = new Set(manifest.logs.map((log) => log.id));
  const pending = [...plan.builds];
  let at = tileOf(manifest.playerStart);
  let tick = 0;
  let carried = 0;
  let score = 0;
  let spent = 0;
  let firstDeposit: number | null = null;
  const skipped: string[] = [];

  for (let guard = 0; guard < 400 && tick < end; guard += 1) {
    const next = pending[0];
    const bridge = next ? manifest.bridges.find((b) => b.id === next.id) : undefined;
    if (next && bridge && tick >= next.afterSeconds * rules.ticksPerSecond) {
      const anchors = bridge.anchors.map(tileOf);
      const toAnchor = (tile: number): number => Math.min(...anchors.map((a) => from(tile)[a]!));
      let funded = true;
      while (carried < bridge.cost) {
        const here = from(at);
        let pick: string | null = null;
        let best = UNREACHABLE;
        for (const id of remaining) {
          const tile = logTile.get(id)!;
          const cost = here[tile]! + toAnchor(tile);
          if (cost < best) [best, pick] = [cost, id];
        }
        if (pick === null) {
          funded = false;
          break;
        }
        tick += here[logTile.get(pick)!]!;
        at = logTile.get(pick)!;
        remaining.delete(pick);
        carried += 1;
      }
      pending.shift();
      const here = from(at);
      const anchor = anchors.reduce((a, b) => (here[a]! <= here[b]! ? a : b));
      if (!funded || here[anchor]! >= UNREACHABLE) {
        skipped.push(bridge.id);
        continue;
      }
      tick += here[anchor]! + rules.buildTicks;
      at = anchor;
      carried -= bridge.cost;
      spent += bridge.cost;
      open.add(bridge.id);
      continue;
    }
    // Best-rate trip: a first log, then nearest neighbours, ending at the lodge in time.
    let bestRate = -1;
    let bestTrip: string[] = [];
    let bestEnd = 0;
    let bestBank = lodge;
    if (carried > 0) {
      const [cost, tile] = toBank(at);
      if (tick + cost <= end) [bestRate, bestTrip, bestEnd, bestBank] = [carried / Math.max(1, cost), [], tick + cost, tile];
    }
    const reach = from(at);
    for (const first of remaining) {
      if (reach[logTile.get(first)!]! >= UNREACHABLE) continue;
      const left = new Set(remaining);
      const trip: string[] = [];
      let position = at;
      let time = tick;
      let candidate: string | null = first;
      while (candidate !== null && trip.length < rules.carryLimit - carried) {
        time += from(position)[logTile.get(candidate)!]!;
        position = logTile.get(candidate)!;
        trip.push(candidate);
        left.delete(candidate);
        const [cost, tile] = toBank(position);
        const rate = (carried + trip.length) / (time + cost - tick);
        if (time + cost <= end && rate > bestRate) [bestRate, bestTrip, bestEnd, bestBank] = [rate, [...trip], time + cost, tile];
        const near = from(position);
        candidate = null;
        let nearest = UNREACHABLE;
        for (const id of left) {
          if (near[logTile.get(id)!]! < nearest) [nearest, candidate] = [near[logTile.get(id)!]!, id];
        }
      }
    }
    if (bestRate < 0) break;
    for (const id of bestTrip) remaining.delete(id);
    score += carried + bestTrip.length;
    carried = 0;
    tick = bestEnd;
    at = bestBank;
    firstDeposit ??= tick;
  }
  return { label: plan.label, score, spent, firstDeposit, left: remaining.size, skipped };
};

const plans = (manifest: DailyManifest): Plan[] => {
  const ids = manifest.bridges.map((bridge) => bridge.id);
  const delays = [0, 10, 20, 30];
  const when = (seconds: number): string => (seconds === 0 ? 'first chance' : `after ${seconds}s`);
  const out: Plan[] = [{ label: 'never build', builds: [] }];
  for (const id of ids) {
    for (const afterSeconds of delays) out.push({ label: `${id} ${when(afterSeconds)}`, builds: [{ id, afterSeconds }] });
  }
  for (const a of ids) {
    for (const b of ids) {
      if (a === b) continue;
      for (const afterSeconds of delays) {
        out.push({ label: `${a}, then ${b} ${when(afterSeconds)}`, builds: [{ id: a, afterSeconds: 0 }, { id: b, afterSeconds }] });
      }
    }
  }
  if (ids.length === 3) out.push({ label: `${ids.join(', ')}`, builds: ids.map((id) => ({ id, afterSeconds: 0 })) });
  return out;
};

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const files =
  args.length > 0
    ? args
    : readdirSync(join(root, 'content/templates'))
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => join(root, 'content/templates', name));

for (const file of files) {
  const manifest = load(file);
  const rate = RULES[manifest.rulesVersion].ticksPerSecond;
  const results = plans(manifest)
    .map((plan) => estimate(manifest, plan))
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const costs = manifest.bridges.map((bridge) => `${bridge.id} ${bridge.cost}`).join(', ');
  console.log(`\n${manifest.templateId}: ${manifest.title} (${manifest.logs.length} logs; ${costs || 'no bridges'})`);
  const never = results.find((result) => result.label === 'never build')!;
  for (const result of [...results.slice(0, 5), ...(results.slice(0, 5).includes(never) ? [] : [never])]) {
    const first = result.firstDeposit === null ? '-' : `${(result.firstDeposit / rate).toFixed(1)}s`;
    const note = result.skipped.length > 0 ? ` (could not build ${result.skipped.join(', ')})` : '';
    console.log(`  ${String(result.score).padStart(3)}  ${result.label.padEnd(48)} spent ${result.spent}, ${result.left} left, first deposit ${first}${note}`);
  }
}
console.log('\nTile-level estimates for authoring only; see the route simulator for engine results.');
