import type { RouteResult, ValidationIssue, ValidationReport } from '../contracts/api.ts';
import { canonicalJson } from '../contracts/canonical.ts';
import type { InputSample } from '../contracts/engine.ts';
import { computeContentHash, type DailyManifest } from '../contracts/manifest.ts';
import { RULES } from '../contracts/rules.ts';
import { checkInvariants, cloneGame, createGame, replayRun, stepGame } from '../game/index.ts';
import { runAutopilot, type AutopilotRun, type StrategyPlan } from './autopilot.ts';
import { distanceSquared, distancesFrom, gridOf, tileOf, type Grid } from './grid.ts';
import { validateChallenge, type ChallengeValidation } from './validate.ts';

/**
 * Baseline route simulation (DAILY_CHALLENGES.md "Content validation" item
 * 9 and the review report). Each strategy is a heuristic sample of the
 * design space, not an optimal solver: the autopilot plays it through the
 * real engine, and its transcript must then pass full replay verification
 * (replayRun) with every engine invariant holding on every tick.
 *
 * Pure and bounded: at most a dozen or so strategies of 600 samples each,
 * no clock and no randomness, so a moderator import can run it on the
 * server. It takes tens of milliseconds per map.
 */

/** Ticks a careful player keeps in hand ("conservative capacity-sized trips"). */
export const CONSERVATIVE_MARGIN_TICKS = 90;
/** Ticks the other strategies keep in hand beyond the pilot's own safety allowance. */
export const DEFAULT_MARGIN_TICKS = 6;
/** Logs within this distance of the densest log form its grove (3 tiles). */
export const GROVE_RADIUS = 3 * 1024;

export type SimulatedRoute = {
  result: RouteResult;
  run: AutopilotRun;
  /** Empty when the transcript passed replay verification and every invariant. */
  problems: string[];
};

/** How a strategy invests: never, as soon as it can, or after banking once. */
export type InvestmentKind = 'never-builds' | 'builds-first' | 'builds-after-deposit';

export const investmentOf = (plan: StrategyPlan): InvestmentKind =>
  plan.builds.length === 0 ? 'never-builds' : plan.timing === 'first-chance' ? 'builds-first' : 'builds-after-deposit';

const orderings = <T>(items: readonly T[]): T[][] => {
  const out: T[][] = [[]];
  const grow = (prefix: T[], rest: readonly T[]): void => {
    rest.forEach((item, i) => {
      const next = [...prefix, item];
      out.push(next);
      grow(next, [...rest.slice(0, i), ...rest.slice(i + 1)]);
    });
  };
  grow([], items);
  return out;
};

type Topology = {
  grid: Grid;
  startTile: number;
  lodgeTile: number;
  reachableFrom: (open: ReadonlySet<string>) => Int32Array;
  /** Bridge orders in which every bridge has a reachable anchor when its turn comes. */
  feasible: string[][];
};

const topologyOf = (manifest: DailyManifest): Topology => {
  const rules = RULES[manifest.rulesVersion];
  const grid = gridOf(manifest, rules);
  const startTile = tileOf(grid, manifest.playerStart);
  const cache = new Map<string, Int32Array>();
  const reachableFrom = (open: ReadonlySet<string>): Int32Array => {
    const key = [...open].sort().join(',');
    let dist = cache.get(key);
    if (!dist) {
      dist = distancesFrom(grid, open, [startTile]);
      cache.set(key, dist);
    }
    return dist;
  };
  const anchorTiles = new Map(
    manifest.bridges.map((bridge) => [bridge.id, bridge.anchors.map((anchor) => tileOf(grid, anchor))])
  );
  const feasible = orderings(manifest.bridges.map((bridge) => bridge.id)).filter((order) => {
    const open = new Set<string>();
    for (const id of order) {
      const dist = reachableFrom(open);
      if (!anchorTiles.get(id)!.some((tile) => dist[tile]! >= 0)) return false;
      open.add(id);
    }
    return true;
  });
  return { grid, startTile, lodgeTile: tileOf(grid, manifest.lodge), reachableFrom, feasible };
};

const costOf = (manifest: DailyManifest, order: readonly string[]): number =>
  order.reduce((sum, id) => sum + (manifest.bridges.find((bridge) => bridge.id === id)?.cost ?? 0), 0);

/** The cheapest feasible build order whose open bridges satisfy `goal` (fewer bridges, then names, break ties). */
const cheapestOrder = (manifest: DailyManifest, topology: Topology, goal: (open: ReadonlySet<string>) => boolean): string[] | null => {
  let best: string[] | null = null;
  for (const order of topology.feasible) {
    if (!goal(new Set(order))) continue;
    if (
      best === null ||
      costOf(manifest, order) < costOf(manifest, best) ||
      (costOf(manifest, order) === costOf(manifest, best) &&
        (order.length < best.length || (order.length === best.length && order.join(',') < best.join(','))))
    ) {
      best = order;
    }
  }
  return best;
};

/** The densest grove among logs reachable with every bridge open: the log with most neighbours within GROVE_RADIUS. */
export const densestGrove = (manifest: DailyManifest): { centre: string; members: string[] } | null => {
  const topology = topologyOf(manifest);
  const all = topology.reachableFrom(new Set(manifest.bridges.map((bridge) => bridge.id)));
  const reachable = manifest.logs.filter((log) => all[tileOf(topology.grid, log)]! >= 0);
  let best: { centre: string; members: string[] } | null = null;
  for (const log of reachable) {
    const members = reachable.filter((other) => distanceSquared(log, other) <= GROVE_RADIUS * GROVE_RADIUS).map((other) => other.id);
    if (best === null || members.length > best.members.length) best = { centre: log.id, members };
  }
  return best;
};

/**
 * The strategies simulated for a map: four baselines from the spec, then
 * targeted variants for investment timing. Plans that would play out the
 * same are listed once, under the first name.
 */
export const strategiesFor = (manifest: DailyManifest): StrategyPlan[] => {
  const topology = topologyOf(manifest);
  const none = new Set<string>();
  const before = topology.reachableFrom(none);
  const fromLodge = distancesFrom(topology.grid, none, [topology.lodgeTile]);
  const ids = manifest.bridges.map((bridge) => bridge.id).sort();
  const plan = (name: string, builds: readonly string[], rest: Partial<StrategyPlan> = {}): StrategyPlan => ({
    name,
    builds,
    timing: 'first-chance',
    trips: 'rate',
    grove: [],
    marginTicks: DEFAULT_MARGIN_TICKS,
    ...rest,
  });

  // The bridge whose reachable anchor is nearest the lodge.
  let nearestBridge: string | null = null;
  let nearestSteps = Number.POSITIVE_INFINITY;
  for (const bridge of [...manifest.bridges].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const anchor of bridge.anchors) {
      const tile = tileOf(topology.grid, anchor);
      if (before[tile]! >= 0 && fromLodge[tile]! >= 0 && fromLodge[tile]! < nearestSteps) {
        nearestSteps = fromLodge[tile]!;
        nearestBridge = bridge.id;
      }
    }
  }

  const grove = densestGrove(manifest);
  const centreTile = grove ? tileOf(topology.grid, manifest.logs.find((log) => log.id === grove.centre)!) : -1;
  const groveBuilds = grove ? (cheapestOrder(manifest, topology, (open) => topology.reachableFrom(open)[centreTile]! >= 0) ?? []) : [];

  const prerequisites = (id: string): string[] | null => {
    const anchors = manifest.bridges.find((bridge) => bridge.id === id)!.anchors.map((anchor) => tileOf(topology.grid, anchor));
    const order = cheapestOrder(manifest, topology, (open) => {
      if (open.has(id)) return false;
      const dist = topology.reachableFrom(open);
      return anchors.some((tile) => dist[tile]! >= 0);
    });
    return order;
  };
  const everything = cheapestOrder(manifest, topology, (open) => open.size === ids.length);

  const plans: StrategyPlan[] = [
    plan('nearby-banking', [], { trips: 'nearby' }),
    plan('nearest-bridge-first', nearestBridge ? [nearestBridge] : []),
    plan('densest-grove-first', groveBuilds, { trips: 'grove', grove: grove?.members ?? [] }),
    plan('capacity-trips', [], { trips: 'capacity', marginTicks: CONSERVATIVE_MARGIN_TICKS }),
    plan('never-build', []),
  ];
  for (const id of ids) {
    const first = prerequisites(id);
    const builds = first === null ? [id] : [...first, id];
    plans.push(plan(`${id}-first-chance`, builds));
    plans.push(plan(`${id}-after-deposit`, builds, { timing: 'after-first-deposit' }));
  }
  if (ids.length >= 2 && everything) {
    plans.push(plan('all-bridges-first-chance', everything));
    plans.push(plan('all-bridges-after-deposit', everything, { timing: 'after-first-deposit' }));
  }

  const seen = new Set<string>();
  return plans.filter((candidate) => {
    const { name: _name, ...shape } = candidate;
    const key = canonicalJson({ ...shape, builds: [...shape.builds], grove: [...shape.grove] });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Check 9 for one transcript: replayRun must accept it and reach the same
 * summary and final state hash, and every invariant must hold on every
 * tick of a fresh replay. Returns problems; empty means verified.
 */
export type VerifyOptions = {
  /**
   * Check invariants after every Nth tick (default 1, every tick). The
   * engine's checkInvariants costs about 20 microseconds, so every tick adds
   * roughly 30 ms per transcript; a server caller may pass 3 (every sample).
   */
  invariantStride?: number;
};

export const verifyTranscript = (
  manifest: DailyManifest,
  frames: readonly InputSample[],
  expected?: AutopilotRun['summary'],
  options: VerifyOptions = {}
): string[] => {
  const stride = Math.max(1, Math.floor(options.invariantStride ?? 1));
  const problems: string[] = [];
  const replay = replayRun(manifest, frames);
  if (!replay.ok) return [`replay verification rejected the transcript: ${replay.message}`];
  if (expected && canonicalJson(replay.summary) !== canonicalJson(expected)) {
    problems.push(`replay ended differently (score ${replay.summary.score}, expected ${expected.score})`);
  }
  const rules = RULES[manifest.rulesVersion];
  const game = createGame(manifest);
  let previous = cloneGame(game).state;
  for (let tick = 0; tick < rules.durationTicks; tick += 1) {
    stepGame(game, tick % rules.ticksPerSample === 0 ? frames[tick / rules.ticksPerSample]! : null);
    if ((tick + 1) % stride !== 0 && tick !== rules.durationTicks - 1) continue;
    const broken = checkInvariants(game, previous);
    previous = cloneGame(game).state;
    if (broken.length > 0) {
      problems.push(`invariant broken on tick ${tick}: ${broken[0]}`);
      break;
    }
  }
  return problems;
};

/** Logs the route could never have reached with the bridges it ended with. */
const unreachableWith = (manifest: DailyManifest, open: readonly string[]): number => {
  const topology = topologyOf(manifest);
  const dist = topology.reachableFrom(new Set(open));
  return manifest.logs.filter((log) => dist[tileOf(topology.grid, log)]! < 0).length;
};

/** Plays and verifies every strategy for a manifest that passed parseManifest. */
export const simulateRouteDetails = (manifest: DailyManifest, options: VerifyOptions = {}): SimulatedRoute[] =>
  strategiesFor(manifest).map((plan) => {
    const run = runAutopilot(manifest, plan);
    const problems = verifyTranscript(manifest, run.frames, run.summary, options);
    const result: RouteResult = {
      strategy: plan.name,
      score: run.summary.score,
      spentLogs: run.summary.spentLogs,
      bridgesBuilt: run.summary.bridgesBuilt,
      deposits: run.summary.deposits,
      firstDepositTick: run.summary.firstDepositTick,
      unreachableLogs: unreachableWith(manifest, run.openBridges),
    };
    return { result, run, problems };
  });

export const simulateRoutes = (manifest: DailyManifest, options: VerifyOptions = {}): RouteResult[] =>
  simulateRouteDetails(manifest, options).map((route) => route.result);

/** Route-level findings: failed verification is an error; dead ends are warnings. */
export const routeIssues = (manifest: DailyManifest, routes: readonly SimulatedRoute[]): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];
  for (const route of routes) {
    for (const problem of route.problems) {
      issues.push({ path: 'routes', message: `${route.result.strategy}: ${problem}`, severity: 'error' });
    }
  }
  if (routes.length > 0 && routes.every((route) => route.result.score === 0)) {
    issues.push({ path: 'routes', message: 'no tested route banks a single log', severity: 'error' });
  }
  manifest.bridges.forEach((bridge, i) => {
    const planned = routes.filter((route) => route.run.plan.builds.includes(bridge.id));
    if (planned.length > 0 && planned.every((route) => !route.run.openBridges.includes(bridge.id))) {
      issues.push({
        path: `bridges[${i}]`,
        message: `${bridge.id}: none of the ${planned.length} tested routes that planned it managed to build it`,
        severity: 'warning',
      });
    }
  });
  return issues;
};

/** Combines a content validation with simulated routes into the contract's report. */
export const assembleReport = (
  validation: ChallengeValidation,
  routes: readonly SimulatedRoute[],
  generatedAt: string,
  input?: unknown
): ValidationReport => {
  const issues: ValidationIssue[] = [...validation.issues];
  let contentHash = validation.manifest?.contentHash ?? '';
  if (validation.manifest) {
    issues.push(...routeIssues(validation.manifest, routes));
  } else if (input !== undefined) {
    try {
      contentHash = computeContentHash(input as DailyManifest);
    } catch {
      contentHash = '';
    }
  }
  return {
    contentHash,
    ok: !issues.some((issue) => issue.severity === 'error'),
    issues,
    routes: routes.map((route) => route.result),
    generatedAt,
  };
};

/**
 * The moderator-facing review: content validation plus route simulation.
 * `generatedAt` is supplied by the caller (shared code reads no clock).
 * Routes are simulated whenever the manifest parses, even if a design check
 * failed, so a broken map shows how play actually goes wrong.
 */
export const buildValidationReport = (input: unknown, generatedAt: string, options: VerifyOptions = {}): ValidationReport => {
  const validation = validateChallenge(input);
  const routes = validation.manifest ? simulateRouteDetails(validation.manifest, options) : [];
  return assembleReport(validation, routes, generatedAt, input);
};
