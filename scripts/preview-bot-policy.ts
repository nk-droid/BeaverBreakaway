/**
 * preview-bot-policy: how the preview's computer players choose their input
 * (harness only, demo/motion-depth). A bot sees what a client sees, its own
 * prediction of the shared bb-live-1 match, and answers every 100 ms input
 * sample with one direction and an optional build press. Nothing here
 * touches the network or a clock: preview-bots.ts plays it through the real
 * /api/live routes, and `playOffline` runs it on the engine alone (tests).
 *
 * Every skill hauls logs along shortest tile paths over the live blocked
 * map (rivers stay closed until a bridge opens), aims at the farthest
 * waypoint its collision box can reach in a straight line, banks when its
 * train is big enough, full, or the clock says so, and sidesteps when it
 * stops moving or stands on top of another beaver. The skills differ in
 * how well they do it:
 *  - easy: looks at the board every 0.7 s, banks 2-4 logs at a time, takes
 *    one of the logs nearest as the crow flies, strolls off and pauses now
 *    and then, bumps into whoever is in the way, and never builds;
 *  - normal: looks every 0.3 s, takes the nearest log by path, banks 6-9,
 *    leaves logs a rival is closer to, steers clear of bumps that would
 *    cost logs, and in half its matches builds a bridge that plainly pays;
 *  - hard: looks every sample, plans whole trips by logs per tick (the
 *    content simulator's 'rate' trips), builds every bridge whose payoff
 *    beats its cost, keeps the tightest time margin, steers clear of costly
 *    bumps, and when its own train is nearly empty runs down loaded rivals
 *    outside the lodge's safe radius to knock their logs loose (any carrier,
 *    when it is short of logs for a bridge and none are left to pick up).
 * A bridge's payoff: the crowd (every beaver) banks the cheapest round
 * trips first in the time left; the bridge is worth the bot's share of the
 * extra logs it brings within reach, less its cost and the walk to it.
 */
import type { InputSample } from '../src/shared/contracts/engine.ts';
import { LIVE_RULES, type LiveBeaverState, type LiveEvent, type LiveGame, type LiveSlotSummary } from '../src/shared/contracts/live.ts';
import type { DailyManifest } from '../src/shared/contracts/manifest.ts';
import { RULES, RULES_V1 } from '../src/shared/contracts/rules.ts';
import { createLiveGame, liveBuildTarget, stepLiveGame } from '../src/shared/game/live/index.ts';

const R = RULES[RULES_V1];
const SIZE = R.tileSize;
const SIDE = R.worldTiles;
const CELLS = SIDE * SIDE;
const IDLE = R.idleDirection;
const SAMPLE_TICKS = R.ticksPerSample;
const TICKS_PER_TILE = SIZE / R.speedPerTick;
/** Ticks of slack on every walk-home estimate (as the content simulator). */
const HOME_SAFETY_TICKS = 9;
/** Path tiles ahead checked for a straight, clear line. */
const LOOKAHEAD_TILES = 8;
/** Samples without getting closer before a goal is dropped. */
const PATIENCE = 40;
/** Logs that share one trip's walk, in the bridge payoff estimate. */
const TRIP_SHARE = 6;
/** A rival carrying at least this many logs, within this many tiles, is worth running down. */
const CHASE_LOAD = 4;
const CHASE_RANGE = 6;

export type BotSkill = 'easy' | 'normal' | 'hard';
export const BOT_SKILLS: readonly BotSkill[] = ['easy', 'normal', 'hard'];
export const isBotSkill = (value: unknown): value is BotSkill => BOT_SKILLS.includes(value as BotSkill);

export type BotProfile = {
  /** Samples between fresh looks at the board (reaction time). */
  thinkEvery: number;
  /** A trip banks once the train holds this many logs (drawn per trip). */
  load: readonly [number, number];
  /** Chance, at each fresh look, of strolling somewhere for a moment. */
  wander: number;
  /** Chance, per sample, of a short pause. */
  dawdle: number;
  /** Ticks kept in hand when deciding to head home. */
  homeMargin: number;
  /** straight: nearest as the crow flies; nearest: by path; rate: best logs per tick over a whole trip. */
  route: 'straight' | 'nearest' | 'rate';
  /** Leaves a log to a rival this much closer to it (0: never). */
  yieldTo: number;
  /** Chance per match of building at all. */
  buildChance: number;
  /** Logs a bridge must earn beyond its cost before the bot builds it. */
  buildMargin: number;
  /** Farthest anchor (tile steps) worth a build. */
  buildReach: number;
  /** Runs down loaded rivals outside the lodge's safe radius. */
  bumps: boolean;
  /** Tiles within which it steers clear of a bump that would cost logs (0: never). */
  evade: number;
};

export const BOT_PROFILES: Readonly<Record<BotSkill, BotProfile>> = {
  easy: { thinkEvery: 7, load: [2, 4], wander: 0.15, dawdle: 0.04, homeMargin: 75, route: 'straight', yieldTo: 0, buildChance: 0, buildMargin: Infinity, buildReach: 0, bumps: false, evade: 0 },
  normal: { thinkEvery: 3, load: [6, 9], wander: 0, dawdle: 0, homeMargin: 40, route: 'nearest', yieldTo: 1, buildChance: 0.5, buildMargin: 2, buildReach: 7, bumps: false, evade: 2 },
  hard: { thinkEvery: 1, load: [12, 12], wander: 0, dawdle: 0, homeMargin: 21, route: 'rate', yieldTo: 1, buildChance: 1, buildMargin: 0, buildReach: 16, bumps: true, evade: 2 },
};

export type BotDecision = { direction: number; build: boolean };

type Point = { x: number; y: number };

const tileOf = (x: number, y: number): number => Math.floor(y / SIZE) * SIDE + Math.floor(x / SIZE);
const centreOf = (tile: number): Point => ({ x: (tile % SIDE) * SIZE + SIZE / 2, y: Math.floor(tile / SIDE) * SIZE + SIZE / 2 });
const squared = (dx: number, dy: number): number => dx * dx + dy * dy;

/** A small seeded generator (mulberry32), so a bot's whims replay exactly for one seed. */
export const seededRandom = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** FNV-1a of a string, for seeds. */
export const hashSeed = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

/** The direction-table index closest to (dx, dy), by integer dot product; idle for no vector. */
export const directionToward = (dx: number, dy: number): number => {
  if (dx === 0 && dy === 0) return IDLE;
  let best = IDLE;
  let bestDot = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < R.directionCount; i += 1) {
    const [vx, vy] = R.directions[i]!;
    const dot = vx * dx + vy * dy;
    if (dot > bestDot) {
      bestDot = dot;
      best = i;
    }
  }
  return best;
};

// ---------------------------------------------------------------- terrain

/**
 * Path distances on one map, shared by every bot playing it. A field is the
 * tile steps from every tile to a target over tiles walkable right now (4-
 * connected, as the beaver's box moves); -1 where unreachable. Fields are
 * cached per set of open bridges, the only thing that changes the blocked
 * map, so bots predicting different bridge states never mix them up.
 */
export class BotTerrain {
  readonly manifest: DailyManifest;
  readonly lodge: Point;
  readonly lodgeTile: number;
  /** Tiles any part of which lies inside the lodge's deposit zone. */
  readonly bankZone: Uint8Array;
  private readonly sets = new Map<string, Map<number, Int32Array>>();

  constructor(manifest: DailyManifest) {
    this.manifest = manifest;
    this.lodge = { x: manifest.lodge.positionX, y: manifest.lodge.positionY };
    this.lodgeTile = tileOf(this.lodge.x, this.lodge.y);
    const bank = manifest.lodge.bankRadius * manifest.lodge.bankRadius;
    this.bankZone = new Uint8Array(CELLS);
    for (let i = 0; i < CELLS; i += 1) {
      const col = i % SIDE;
      const row = Math.floor(i / SIDE);
      const nx = Math.min(Math.max(this.lodge.x, col * SIZE), (col + 1) * SIZE);
      const ny = Math.min(Math.max(this.lodge.y, row * SIZE), (row + 1) * SIZE);
      this.bankZone[i] = squared(nx - this.lodge.x, ny - this.lodge.y) <= bank ? 1 : 0;
    }
  }

  private cache(game: LiveGame): Map<number, Int32Array> {
    const bridges = game.state.bridges;
    const key = Object.keys(bridges)
      .filter((id) => bridges[id] === 'OPEN')
      .join(',');
    let set = this.sets.get(key);
    if (!set) {
      if (this.sets.size >= 6) this.sets.clear();
      set = new Map();
      this.sets.set(key, set);
    }
    if (set.size > 2_000) set.clear();
    return set;
  }

  /** Steps from every tile to `target` in `game` now; with `avoid`, through no bank-zone tile but the target. */
  field(game: LiveGame, target: number, avoid = false): Int32Array {
    const cache = this.cache(game);
    const slot = avoid ? target + CELLS : target;
    let dist = cache.get(slot);
    if (!dist) {
      dist = bfs(game.blocked, target, avoid ? this.bankZone : null);
      cache.set(slot, dist);
    }
    return dist;
  }

  /** Steps to the lodge with one more bridge open (for the payoff estimate). */
  fieldWithBridge(game: LiveGame, bridgeId: string): Int32Array {
    const cache = this.cache(game);
    const index = this.manifest.bridges.findIndex((bridge) => bridge.id === bridgeId);
    const slot = 2 * CELLS + index;
    let dist = cache.get(slot);
    if (!dist) {
      const blocked = game.blocked.slice();
      for (const cell of this.manifest.bridges[index]?.cells ?? []) blocked[cell] = 0;
      dist = bfs(blocked, this.lodgeTile, null);
      cache.set(slot, dist);
    }
    return dist;
  }

  /** The collision box fits at (x, y). */
  private boxClear(blocked: Uint8Array, x: number, y: number): boolean {
    const r = R.playerRadius;
    const left = Math.floor((x - r) / SIZE);
    const right = Math.floor((x + r - 1) / SIZE);
    const top = Math.floor((y - r) / SIZE);
    const bottom = Math.floor((y + r - 1) / SIZE);
    if (left < 0 || top < 0 || right >= SIDE || bottom >= SIDE) return false;
    for (let row = top; row <= bottom; row += 1) {
      for (let col = left; col <= right; col += 1) if (blocked[row * SIDE + col] !== 0) return false;
    }
    return true;
  }

  /** The box can travel straight from `from` to `to` (checked every 64 units), with `avoid` staying out of the deposit zone. */
  lineClear(blocked: Uint8Array, from: Point, to: Point, avoid: boolean): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 64));
    const bank = this.manifest.lodge.bankRadius * this.manifest.lodge.bankRadius;
    for (let i = 1; i <= n; i += 1) {
      const px = from.x + Math.round((dx * i) / n);
      const py = from.y + Math.round((dy * i) / n);
      if (!this.boxClear(blocked, px, py)) return false;
      if (avoid && squared(px - this.lodge.x, py - this.lodge.y) <= bank) return false;
    }
    return true;
  }

  /**
   * Where to steer for `target` along the field: the target itself when it
   * is in plain reach, else the farthest of the next few path tiles in a
   * clear straight line, else the centre of the tile the beaver is on.
   */
  aim(game: LiveGame, from: Point, target: Point, targetTile: number, avoid: boolean, recentre: boolean): Point {
    const start = tileOf(from.x, from.y);
    if (start === targetTile) return target;
    if (recentre) return centreOf(start);
    const dist = this.field(game, targetTile, avoid);
    const waypoints: number[] = [];
    let at = start;
    while (waypoints.length < LOOKAHEAD_TILES && dist[at]! > 0) {
      const x = at % SIDE;
      const options = [x < SIDE - 1 ? at + 1 : -1, x > 0 ? at - 1 : -1, at + SIDE < CELLS ? at + SIDE : -1, at - SIDE];
      const next = options.find((n) => n >= 0 && dist[n] === dist[at]! - 1);
      if (next === undefined) break;
      waypoints.push(next);
      at = next;
    }
    if (waypoints[waypoints.length - 1] === targetTile && this.lineClear(game.blocked, from, target, avoid)) return target;
    for (let i = waypoints.length - 1; i >= 0; i -= 1) {
      const point = centreOf(waypoints[i]!);
      if (this.lineClear(game.blocked, from, point, avoid)) return point;
    }
    return centreOf(start);
  }
}

const bfs = (blocked: Uint8Array, target: number, closed: Uint8Array | null): Int32Array => {
  const dist = new Int32Array(CELLS).fill(-1);
  if (target < 0 || target >= CELLS || blocked[target] !== 0) return dist;
  dist[target] = 0;
  const queue = [target];
  for (let head = 0; head < queue.length; head += 1) {
    const at = queue[head]!;
    const x = at % SIDE;
    const next = [x < SIDE - 1 ? at + 1 : -1, x > 0 ? at - 1 : -1, at + SIDE < CELLS ? at + SIDE : -1, at - SIDE];
    for (const n of next) {
      if (n < 0 || dist[n] !== -1 || blocked[n] !== 0 || (closed !== null && closed[n] === 1)) continue;
      dist[n] = dist[at]! + 1;
      queue.push(n);
    }
  }
  return dist;
};

/** Logs the crowd banks with `budget` tile steps between them, cheapest round trips first. */
const haul = (costs: number[], budget: number): number => {
  costs.sort((a, b) => a - b);
  let spent = 0;
  let count = 0;
  for (const cost of costs) {
    if (!Number.isFinite(cost)) break;
    spent += cost / TRIP_SHARE;
    if (spent > budget) break;
    count += 1;
  }
  return count;
};

// ---------------------------------------------------------------- the brain

type Goal =
  | { kind: 'rest' }
  | { kind: 'home' }
  | { kind: 'log'; id: string }
  | { kind: 'wander'; tile: number; until: number }
  /** Runs at `slot` while it carries at least `load` and we carry at most `mine`. */
  | { kind: 'chase'; slot: number; until: number; load: number; mine: number }
  | { kind: 'build'; bridgeId: string; anchor: number; logId: string | null; since: number };

type Candidate = { id: string; x: number; y: number; tile: number; steps: number; home: number };

export type BotBrainOptions = { manifest: DailyManifest; slot: number; skill: BotSkill; seed: number; terrain?: BotTerrain };

/**
 * One bot's decisions for one match. `decide` is called once per input
 * sample, in order, with the bot's prediction of the match at that
 * sample's tick (before the sample is read). The brain keeps only its own
 * intentions between calls; the game is the only truth it reads.
 */
export class BotBrain {
  readonly slot: number;
  readonly skill: BotSkill;
  readonly terrain: BotTerrain;
  private readonly profile: BotProfile;
  private readonly random: () => number;
  private readonly willBuild: boolean;
  private goal: Goal = { kind: 'rest' };
  private plannedAt = Number.NEGATIVE_INFINITY;
  private last: Point = { x: Number.NaN, y: Number.NaN };
  private lastDirection = IDLE;
  private stalls = 0;
  private detour = 0;
  private detourDirection = IDLE;
  private best = Number.POSITIVE_INFINITY;
  private since = 0;
  private pause = 0;
  private tripLoad: number;
  private depositsSeen = 0;
  private bumpsSeen = 0;
  private nextBuildLook = 0;
  private chaseReadyAt = 0;
  /** A build waiting while a chase knocks logs loose for it. */
  private pendingBuild: Extract<Goal, { kind: 'build' }> | null = null;
  /** Logs given up on, until a sample. */
  private readonly shunned = new Map<string, number>();
  /** Build presses sent and rivals run down, for tests and the debug line. */
  presses = 0;
  chases = 0;

  constructor(options: BotBrainOptions) {
    this.slot = options.slot;
    this.skill = options.skill;
    this.terrain = options.terrain ?? new BotTerrain(options.manifest);
    this.profile = BOT_PROFILES[options.skill];
    this.random = seededRandom(options.seed);
    this.willBuild = this.profile.buildChance > 0 && this.random() < this.profile.buildChance;
    this.tripLoad = this.drawLoad();
  }

  /** The current goal in a word or two (debug). */
  get intent(): string {
    const g = this.goal;
    return g.kind === 'log' ? `log ${g.id}` : g.kind === 'build' ? `build ${g.bridgeId}` : g.kind === 'chase' ? `chase ${g.slot}` : g.kind;
  }

  private drawLoad(): number {
    const [lo, hi] = this.profile.load;
    return lo + Math.floor(this.random() * (hi - lo + 1));
  }

  private say(direction: number, build = false): BotDecision {
    this.lastDirection = direction;
    if (build) this.presses += 1;
    return { direction, build };
  }

  private setGoal(goal: Goal): void {
    const same = JSON.stringify(goal) === JSON.stringify(this.goal);
    if (goal.kind === 'chase' && this.goal.kind !== 'chase') {
      this.chases += 1;
      // One run at a time, with a breather after it.
      this.chaseReadyAt = Math.max(this.chaseReadyAt, goal.until + 20);
    }
    this.goal = goal;
    if (!same) {
      this.best = Number.POSITIVE_INFINITY;
      this.since = 0;
    }
  }

  decide(game: LiveGame, sample: number): BotDecision {
    const state = game.state;
    const me = state.beavers[this.slot];
    if (!me || state.finished) return this.say(IDLE);
    if (me.construction !== null) return this.say(IDLE);
    const moved = Math.abs(me.playerX - this.last.x) + Math.abs(me.playerY - this.last.y);
    this.stalls = this.lastDirection !== IDLE && moved < 24 ? this.stalls + 1 : 0;
    this.last = { x: me.playerX, y: me.playerY };
    if (me.metrics.deposits !== this.depositsSeen) {
      this.depositsSeen = me.metrics.deposits;
      this.tripLoad = this.drawLoad();
    }
    if (me.metrics.bumps !== this.bumpsSeen) {
      this.bumpsSeen = me.metrics.bumps;
      if (this.goal.kind === 'chase') this.setGoal({ kind: 'rest' });
      this.chaseReadyAt = Math.max(this.chaseReadyAt, sample + 60);
    }
    if (this.pause > 0) {
      this.pause -= 1;
      return this.say(IDLE);
    }
    if (this.profile.dawdle > 0 && this.random() < this.profile.dawdle) {
      this.pause = 1 + Math.floor(this.random() * 4);
      return this.say(IDLE);
    }
    const fresh = sample - this.plannedAt >= this.profile.thinkEvery;
    const broken = !this.goalHolds(game, sample);
    if (fresh || (broken && this.profile.thinkEvery <= 3) || this.since > PATIENCE) {
      if (this.since > PATIENCE && this.goal.kind === 'log') this.shunned.set(this.goal.id, sample + 100);
      this.plan(game, sample);
    }
    return this.act(game);
  }

  // ------------------------------------------------------------ goals

  private carrying(game: LiveGame): number {
    return game.state.beavers[this.slot]?.carried.length ?? 0;
  }

  private outsideSafety(beaver: LiveBeaverState, extra = 0): boolean {
    const safe = LIVE_RULES.lodgeSafeRadius + extra;
    return squared(beaver.playerX - this.terrain.lodge.x, beaver.playerY - this.terrain.lodge.y) > safe * safe;
  }

  private goalHolds(game: LiveGame, sample: number): boolean {
    const state = game.state;
    const me = state.beavers[this.slot]!;
    const g = this.goal;
    switch (g.kind) {
      case 'rest':
        return true;
      case 'home':
        return me.carried.length > 0;
      case 'log':
        return state.worldLogs.some((log) => log.id === g.id);
      case 'wander':
        return sample < g.until && tileOf(me.playerX, me.playerY) !== g.tile;
      case 'chase': {
        const target = state.beavers[g.slot];
        return (
          target !== undefined &&
          sample < g.until &&
          target.carried.length >= g.load &&
          target.bumpCooldown === 0 &&
          me.bumpCooldown === 0 &&
          me.carried.length <= g.mine &&
          this.outsideSafety(target)
        );
      }
      case 'build':
        return state.bridges[g.bridgeId] === 'CLOSED';
    }
  }

  private plan(game: LiveGame, sample: number): void {
    this.plannedAt = sample;
    const state = game.state;
    const me = state.beavers[this.slot]!;
    const carried = me.carried.length;
    const ticksLeft = R.durationTicks - state.tick;
    const here = tileOf(me.playerX, me.playerY);
    const fromMe = this.terrain.field(game, here);
    const toLodge = this.terrain.field(game, this.terrain.lodgeTile);
    const homeSteps = toLodge[here]!;
    const homeTicks = homeSteps < 0 ? Number.POSITIVE_INFINITY : (homeSteps + 1) * TICKS_PER_TILE + HOME_SAFETY_TICKS;

    // A chase called off early (the target banked or got away) leaves us ready again soon.
    if (this.goal.kind === 'chase' && sample < this.goal.until && !this.goalHolds(game, sample)) this.chaseReadyAt = sample + 10;
    // A chase that ended hands back to the build it was freeing logs for.
    const pending = this.pendingBuild;
    if (pending && !(this.goal.kind === 'chase' && this.goalHolds(game, sample))) {
      this.pendingBuild = null;
      if (state.bridges[pending.bridgeId] === 'CLOSED') this.setGoal(pending);
    }
    // A build under way carries on while it can still finish. With no free
    // log left to gather, a bot that bumps knocks some loose from a carrier,
    // holding what it has meanwhile; others give up.
    if (this.goal.kind === 'build') {
      const kept = this.keepBuilding(game, sample, fromMe, ticksLeft);
      if (kept === 'ok') return;
      if (kept === 'starved') {
        const build = this.goal;
        const chase = this.profile.bumps ? this.findChase(game, sample, ticksLeft, true) : null;
        if (chase) {
          this.pendingBuild = build;
          this.setGoal(chase);
          return;
        }
        if (this.profile.bumps && carried > 0) return;
        this.goal = { kind: 'rest' };
      }
    }
    // Full, or the clock says so: bank.
    if (carried > 0 && (carried >= R.carryLimit || ticksLeft <= homeTicks + this.profile.homeMargin)) {
      this.setGoal({ kind: 'home' });
      return;
    }
    // A loaded rival to knock over (hard).
    if (this.goal.kind === 'chase' && this.goalHolds(game, sample)) return;
    if (this.profile.bumps) {
      const chase = this.findChase(game, sample, ticksLeft, false);
      if (chase) {
        this.setGoal(chase);
        return;
      }
    }
    // A bridge that pays for itself.
    if (this.willBuild) {
      const build = this.findBuild(game, sample, fromMe, toLodge, ticksLeft);
      if (build) {
        this.setGoal(build);
        if (this.keepBuilding(game, sample, fromMe, ticksLeft) !== false) return;
      }
    }
    // A stroll (easy).
    if (this.goal.kind === 'wander' && this.goalHolds(game, sample)) return;
    if (this.profile.wander > 0 && this.random() < this.profile.wander) {
      const wander = this.findWander(fromMe, sample);
      if (wander) {
        this.setGoal(wander);
        return;
      }
    }
    // Logs, or bank what we carry.
    const pool = this.pool(game, sample, fromMe, toLodge, ticksLeft);
    const choice = this.chooseLog(game, pool, carried, homeSteps, ticksLeft);
    if (choice === null) {
      this.setGoal(carried > 0 ? { kind: 'home' } : { kind: 'rest' });
      return;
    }
    // Stick with the current log unless the new one is clearly better (no dithering).
    const g = this.goal;
    if (g.kind === 'log' && g.id !== choice) {
      const current = pool.find((c) => c.id === g.id);
      const next = pool.find((c) => c.id === choice);
      if (current && next && current.steps <= next.steps + 1 && this.profile.route !== 'rate') return;
    }
    this.setGoal({ kind: 'log', id: choice });
  }

  /** Logs worth going for now: reachable, unlocked by the time we arrive, bankable before the bell, not plainly a rival's. */
  private pool(game: LiveGame, sample: number, fromMe: Int32Array, toLodge: Int32Array, ticksLeft: number): Candidate[] {
    const state = game.state;
    const me = state.beavers[this.slot]!;
    const out: Candidate[] = [];
    const yieldTo = this.profile.yieldTo;
    for (const log of state.worldLogs) {
      if ((this.shunned.get(log.id) ?? -1) > sample) continue;
      const tile = tileOf(log.x, log.y);
      const steps = fromMe[tile]!;
      const home = toLodge[tile]!;
      if (steps < 0 || home < 0) continue;
      if (log.lockedUntil > state.tick + steps * TICKS_PER_TILE) continue;
      if ((steps + home + 1) * TICKS_PER_TILE + HOME_SAFETY_TICKS + this.profile.homeMargin > ticksLeft) continue;
      if (yieldTo > 0) {
        const mine = squared(log.x - me.playerX, log.y - me.playerY);
        const near = 2.5 * SIZE;
        const taken = state.beavers.some(
          (other) =>
            other.slot !== this.slot &&
            other.construction === null &&
            other.carried.length < R.carryLimit &&
            squared(log.x - other.playerX, log.y - other.playerY) < Math.min(near * near, yieldTo * yieldTo * mine)
        );
        if (taken) continue;
      }
      out.push({ id: log.id, x: log.x, y: log.y, tile, steps, home });
    }
    return out;
  }

  /** The next log to fetch, or null to bank (or rest when empty-handed). */
  private chooseLog(game: LiveGame, pool: Candidate[], carried: number, homeSteps: number, ticksLeft: number): string | null {
    if (pool.length === 0) return null;
    const me = game.state.beavers[this.slot]!;
    const route = this.profile.route;
    if (route !== 'rate' && carried >= this.tripLoad) return null;
    if (route === 'straight') {
      // One of the few nearest as the crow flies, mostly the nearest (two easy bots rarely pick alike).
      const near = pool
        .map((c) => ({ id: c.id, d: squared(c.x - me.playerX, c.y - me.playerY) }))
        .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
        .slice(0, 3);
      return near[Math.floor(this.random() ** 2 * near.length)]!.id;
    }
    if (route === 'nearest') {
      let best = pool[0]!;
      for (const c of pool) if (c.steps < best.steps || (c.steps === best.steps && c.id < best.id)) best = c;
      // A load in hand and only far logs left: bank it first.
      if (carried >= 3 && best.steps > homeSteps + 8) return null;
      return best.id;
    }
    return this.rateChoice(game, pool, carried, homeSteps, ticksLeft);
  }

  /**
   * Best logs per tick over a whole trip (the content simulator's 'rate'
   * trips): from each of the nearest few logs, extend by nearest neighbour
   * and score every prefix that still banks in time, against banking now.
   */
  private rateChoice(game: LiveGame, pool: Candidate[], carried: number, homeSteps: number, ticksLeft: number): string | null {
    const room = R.carryLimit - carried;
    if (room <= 0) return null;
    const margin = HOME_SAFETY_TICKS + this.profile.homeMargin;
    let bestRate = carried > 0 && homeSteps >= 0 ? carried / ((homeSteps + 1) * TICKS_PER_TILE) : -1;
    let bestId: string | null = null;
    const firsts = pool.slice().sort((a, b) => a.steps - b.steps || (a.id < b.id ? -1 : 1)).slice(0, 10);
    for (const first of firsts) {
      const used = new Set([first.id]);
      let walk = first.steps;
      let at = first;
      let count = 1;
      for (;;) {
        if ((walk + at.home + 1) * TICKS_PER_TILE + margin > ticksLeft) break;
        const rate = (carried + count) / ((walk + at.home + 1) * TICKS_PER_TILE);
        if (rate > bestRate) {
          bestRate = rate;
          bestId = first.id;
        }
        if (count >= room) break;
        const from = this.terrain.field(game, at.tile);
        let next: Candidate | null = null;
        let nextD = Number.POSITIVE_INFINITY;
        for (const c of pool) {
          if (used.has(c.id)) continue;
          const d = from[c.tile]!;
          if (d >= 0 && (d < nextD || (d === nextD && next !== null && c.id < next.id))) {
            next = c;
            nextD = d;
          }
        }
        if (next === null) break;
        used.add(next.id);
        walk += nextD;
        at = next;
        count += 1;
      }
    }
    return bestId;
  }

  private findWander(fromMe: Int32Array, sample: number): Goal | null {
    const tiles: number[] = [];
    for (let t = 0; t < CELLS; t += 1) if (fromMe[t]! >= 2 && fromMe[t]! <= 6) tiles.push(t);
    if (tiles.length === 0) return null;
    return { kind: 'wander', tile: tiles[Math.floor(this.random() * tiles.length)]!, until: sample + 12 + Math.floor(this.random() * 14) };
  }

  /**
   * Hard bots with (nearly) nothing to lose go for a rival carrying four or
   * more who is outside the lodge's safe radius and will not reach it first.
   */
  private findChase(game: LiveGame, sample: number, ticksLeft: number, starved: boolean): Goal | null {
    const me = game.state.beavers[this.slot]!;
    // Starved for a build, any carrier will do and our own few logs are worth the risk.
    const load = starved ? 1 : CHASE_LOAD;
    const range = starved ? 2 * CHASE_RANGE : CHASE_RANGE;
    if (sample < this.chaseReadyAt || me.carried.length > (starved ? 4 : 2) || me.bumpCooldown > 0 || ticksLeft < 90) return null;
    const lodge = this.terrain.lodge;
    const safe = LIVE_RULES.lodgeSafeRadius;
    let best: { slot: number; value: number } | null = null;
    for (const other of game.state.beavers) {
      if (other.slot === this.slot || other.carried.length < load || other.bumpCooldown > 0) continue;
      const dx = lodge.x - other.playerX;
      const dy = lodge.y - other.playerY;
      const toLodge = Math.sqrt(squared(dx, dy));
      if (toLodge < safe + SIZE / 2) continue;
      const gap = Math.sqrt(squared(other.playerX - me.playerX, other.playerY - me.playerY));
      if (gap > range * SIZE) continue;
      // Walking home, it must not reach safety before we reach it.
      const [vx, vy] = R.directions[other.direction] ?? [0, 0];
      const homeward = other.construction === null && (vx * dx + vy * dy) > 0.5 * Math.hypot(vx, vy) * toLodge;
      if (homeward && gap / R.speedPerTick > (toLodge - safe) / R.speedPerTick) continue;
      const value = other.carried.length - gap / SIZE;
      if (best === null || value > best.value) best = { slot: other.slot, value };
    }
    return best ? { kind: 'chase', slot: best.slot, until: sample + 40, load: Math.min(load, 3), mine: starved ? 4 : 2 } : null;
  }

  /**
   * A closed bridge whose opening earns this bot more than it costs. The
   * crowd (every beaver) is assumed to bank the cheapest round trips first
   * with the time left; the bridge's worth to us is our share of the extra
   * logs it puts within reach (the builder crosses first, so a little more
   * than an even share), less its cost and the walk to its anchor.
   */
  private findBuild(game: LiveGame, sample: number, fromMe: Int32Array, toLodge: Int32Array, ticksLeft: number): Goal | null {
    if (sample < this.nextBuildLook || ticksLeft < 600) return null;
    this.nextBuildLook = sample + 20;
    const state = game.state;
    const players = game.players;
    const share = Math.min(1, 2 / players);
    let best: { goal: Goal; gain: number } | null = null;
    for (const bridge of this.terrain.manifest.bridges) {
      if (state.bridges[bridge.id] !== 'CLOSED') continue;
      let anchor = -1;
      let steps = Number.POSITIVE_INFINITY;
      bridge.anchors.forEach((a, i) => {
        const d = fromMe[tileOf(a.positionX, a.positionY)]!;
        if (d >= 0 && d < steps) {
          steps = d;
          anchor = i;
        }
      });
      if (anchor < 0 || steps > this.profile.buildReach) continue;
      const opened = this.terrain.fieldWithBridge(game, bridge.id);
      const now: number[] = [];
      const after: number[] = [];
      for (const log of state.worldLogs) {
        const tile = tileOf(log.x, log.y);
        const a = toLodge[tile]!;
        const b = opened[tile]!;
        now.push(a < 0 ? Number.POSITIVE_INFINITY : 2 * a + 2);
        after.push(b < 0 ? Number.POSITIVE_INFINITY : 2 * b + 2);
      }
      const myTiles = ticksLeft / TICKS_PER_TILE;
      const budget = players * myTiles;
      const before = haul(now, budget);
      const extra = haul(after, budget) - before;
      const rate = before / players / myTiles;
      const detour = (2 * steps + R.buildTicks / TICKS_PER_TILE) * rate;
      const gain = extra * share - bridge.cost - detour;
      if (gain >= this.profile.buildMargin && (best === null || gain > best.gain)) {
        best = { goal: { kind: 'build', bridgeId: bridge.id, anchor, logId: null, since: sample }, gain };
      }
    }
    return best?.goal ?? null;
  }

  /**
   * Re-picks the build's next log. 'starved' when no free log is left to
   * gather; false (and the goal dropped) when it can no longer finish.
   */
  private keepBuilding(game: LiveGame, sample: number, fromMe: Int32Array, ticksLeft: number): 'ok' | 'starved' | false {
    const g = this.goal;
    if (g.kind !== 'build') return false;
    const bridge = this.terrain.manifest.bridges.find((b) => b.id === g.bridgeId);
    const me = game.state.beavers[this.slot]!;
    if (!bridge || game.state.bridges[g.bridgeId] !== 'CLOSED' || ticksLeft < 360 || sample - g.since > 300) {
      this.goal = { kind: 'rest' };
      return false;
    }
    const anchor = bridge.anchors[g.anchor]!;
    const anchorTile = tileOf(anchor.positionX, anchor.positionY);
    if (fromMe[anchorTile]! < 0) {
      this.goal = { kind: 'rest' };
      return false;
    }
    if (me.carried.length >= bridge.cost) {
      g.logId = null;
      return 'ok';
    }
    // Gather on the way: each next log minimizes the walk to it plus on to the anchor.
    const toAnchor = this.terrain.field(game, anchorTile, true);
    let pick: string | null = null;
    let best = Number.POSITIVE_INFINITY;
    for (const log of game.state.worldLogs) {
      if ((this.shunned.get(log.id) ?? -1) > sample || log.lockedUntil > game.state.tick + 30) continue;
      const tile = tileOf(log.x, log.y);
      const a = fromMe[tile]!;
      const b = toAnchor[tile]!;
      if (a < 0 || b < 0) continue;
      if (a + b < best || (a + b === best && pick !== null && log.id < pick)) {
        best = a + b;
        pick = log.id;
      }
    }
    g.logId = pick;
    return pick === null ? 'starved' : 'ok';
  }

  // ------------------------------------------------------------ acting

  private act(game: LiveGame): BotDecision {
    const state = game.state;
    const me = state.beavers[this.slot]!;
    const g = this.goal;
    switch (g.kind) {
      case 'rest':
        return this.say(this.stepAside(game, me) ?? IDLE);
      case 'home':
        return this.walk(game, this.terrain.lodge, this.terrain.lodgeTile, false);
      case 'log': {
        const log = state.worldLogs.find((l) => l.id === g.id);
        // A log someone else took: stand still until the next look (easy reacts late).
        if (!log) return this.say(IDLE);
        return this.walk(game, log, tileOf(log.x, log.y), false);
      }
      case 'wander':
        return this.walk(game, centreOf(g.tile), g.tile, false);
      case 'chase': {
        const target = state.beavers[g.slot];
        if (!target) return this.say(IDLE);
        // Aim a little ahead of where it is going.
        const gap = Math.sqrt(squared(target.playerX - me.playerX, target.playerY - me.playerY));
        const lead = Math.min(18, gap / R.speedPerTick / 2);
        const vector = R.directions[target.direction] ?? [0, 0];
        let point = { x: target.playerX + vector[0] * lead, y: target.playerY + vector[1] * lead };
        let tile = tileOf(point.x, point.y);
        if (tile < 0 || tile >= CELLS || game.blocked[tile] !== 0) {
          point = { x: target.playerX, y: target.playerY };
          tile = tileOf(point.x, point.y);
        }
        return this.walk(game, point, tile, false);
      }
      case 'build': {
        const bridge = this.terrain.manifest.bridges.find((b) => b.id === g.bridgeId);
        if (!bridge) return this.say(IDLE);
        if (me.carried.length < bridge.cost) {
          const log = g.logId === null ? undefined : state.worldLogs.find((l) => l.id === g.logId);
          if (log) return this.walk(game, log, tileOf(log.x, log.y), true);
          // Nothing to gather yet: wait by the anchor with what we have.
          const anchor = bridge.anchors[g.anchor]!;
          if (squared(anchor.positionX - me.playerX, anchor.positionY - me.playerY) <= (2 * SIZE) ** 2) return this.say(this.stepAside(game, me) ?? IDLE);
          return this.walk(game, { x: anchor.positionX, y: anchor.positionY }, tileOf(anchor.positionX, anchor.positionY), true);
        }
        const anchor = bridge.anchors[g.anchor]!;
        const reach = (R.bridgeActivation - R.speedPerTick) ** 2;
        const near = squared(anchor.positionX - me.playerX, anchor.positionY - me.playerY) <= reach;
        const target = liveBuildTarget(game, this.slot);
        if (near && target?.status === 'AVAILABLE' && target.bridgeId === bridge.id && target.affordable) return this.say(IDLE, true);
        return this.walk(game, { x: anchor.positionX, y: anchor.positionY }, tileOf(anchor.positionX, anchor.positionY), true);
      }
    }
  }

  /** One step along the path to `point`, sidestepping when stuck. */
  private walk(game: LiveGame, point: Point, targetTile: number, keepLogs: boolean): BotDecision {
    const me = game.state.beavers[this.slot]!;
    const here = tileOf(me.playerX, me.playerY);
    // Carrying logs for a bridge, route around the deposit zone (unless already in it).
    const avoid = keepLogs && this.carrying(game) > 0 && this.terrain.bankZone[here] === 0;
    const d = this.terrain.field(game, targetTile, avoid)[here]!;
    if (d < 0) {
      this.since = PATIENCE + 1;
      return this.say(IDLE);
    }
    const left = d * SIZE + Math.sqrt(squared(point.x - me.playerX, point.y - me.playerY));
    if (left < this.best - 32) {
      this.best = left;
      this.since = 0;
    } else {
      this.since += 1;
    }
    if (this.detour > 0) {
      this.detour -= 1;
      return this.say(this.detourDirection);
    }
    if (this.stalls > 6) {
      this.stalls = 0;
      this.detour = 3;
      const wanted = directionToward(point.x - me.playerX, point.y - me.playerY);
      const side = this.random() < 0.5 ? 64 : 192;
      this.detourDirection = wanted === IDLE ? Math.floor(this.random() * 256) : (wanted + side) % 256;
      return this.say(this.detourDirection);
    }
    const aim = this.terrain.aim(game, { x: me.playerX, y: me.playerY }, point, targetTile, avoid, this.stalls > 0);
    const direction = this.evade(game, me, aim) ?? directionToward(aim.x - me.playerX, aim.y - me.playerY);
    return this.say(direction === IDLE ? (this.stepAside(game, me) ?? IDLE) : direction);
  }

  /**
   * Standing still on top of another beaver outside the safe radius invites
   * a bump every time the cooldown ends: a step away from it, if open.
   */
  private stepAside(game: LiveGame, me: LiveBeaverState): number | null {
    if (!this.outsideSafety(me, -SIZE / 4)) return null;
    let near: LiveBeaverState | null = null;
    let nearD = 1.2 * SIZE;
    for (const other of game.state.beavers) {
      if (other.slot === this.slot) continue;
      const d = Math.hypot(other.playerX - me.playerX, other.playerY - me.playerY);
      if (d < nearD) {
        near = other;
        nearD = d;
      }
    }
    if (near === null) return null;
    const away = nearD > 0 ? directionToward(Math.round(me.playerX - near.playerX), Math.round(me.playerY - near.playerY)) : Math.floor(this.random() * 256);
    for (const turn of [0, 32, 224, 64, 192]) {
      const direction = (away + turn) % 256;
      const [vx, vy] = R.directions[direction] ?? [0, 0];
      if (this.terrain.lineClear(game.blocked, { x: me.playerX, y: me.playerY }, { x: me.playerX + vx * 3, y: me.playerY + vy * 3 }, false)) return direction;
    }
    return null;
  }

  /**
   * Steers clear of a bump that would cost logs (either beaver carrying,
   * both outside the safe radius, neither cooling down): veers away from the
   * nearest such rival as long as the first steps that way are open; null
   * to keep on. A chase is the only bump a bot means.
   */
  private evade(game: LiveGame, me: LiveBeaverState, aim: Point): number | null {
    if (this.profile.evade <= 0 || this.goal.kind === 'chase' || me.bumpCooldown > 0 || !this.outsideSafety(me, -SIZE / 4)) return null;
    const radius = this.profile.evade * SIZE;
    let threat: LiveBeaverState | null = null;
    let threatD = radius;
    for (const other of game.state.beavers) {
      if (other.slot === this.slot || other.bumpCooldown > 0 || other.construction !== null) continue;
      if (me.carried.length === 0 && other.carried.length === 0) continue;
      if (!this.outsideSafety(other, -SIZE / 4)) continue;
      const d = Math.hypot(other.playerX - me.playerX, other.playerY - me.playerY);
      if (d < threatD) {
        threat = other;
        threatD = d;
      }
    }
    if (threat === null) return null;
    const ax = aim.x - me.playerX;
    const ay = aim.y - me.playerY;
    const al = Math.hypot(ax, ay) || 1;
    const rx = me.playerX - threat.playerX;
    const ry = me.playerY - threat.playerY;
    const rl = Math.hypot(rx, ry) || 1;
    const push = (2 * (radius - threatD)) / radius;
    const direction = directionToward(Math.round((ax / al + (rx / rl) * push) * 1000), Math.round((ay / al + (ry / rl) * push) * 1000));
    const [vx, vy] = R.directions[direction] ?? [0, 0];
    const probe = { x: me.playerX + vx * 3, y: me.playerY + vy * 3 };
    return this.terrain.lineClear(game.blocked, { x: me.playerX, y: me.playerY }, probe, false) ? direction : null;
  }
}

// ---------------------------------------------------------------- offline play

export type OfflineMatch = { summaries: LiveSlotSummary[]; events: LiveEvent[]; presses: number[]; chases: number[] };

/**
 * A whole match of bots on the engine alone, every bot seeing the true
 * state (no network): for tests and for tuning the skills.
 */
export const playOffline = (manifest: DailyManifest, skills: readonly BotSkill[], seed = 1): OfflineMatch => {
  const game = createLiveGame(manifest, skills.length);
  const terrain = new BotTerrain(manifest);
  const brains = skills.map((skill, slot) => new BotBrain({ manifest, slot, skill, seed: hashSeed(`${seed}:${slot}:${skill}`), terrain }));
  const events: LiveEvent[] = [];
  for (let sample = 0; sample < R.inputSamples; sample += 1) {
    const samples: InputSample[] = brains.map((brain) => ({ sample, ...brain.decide(game, sample) }));
    for (let i = 0; i < SAMPLE_TICKS; i += 1) events.push(...stepLiveGame(game, i === 0 ? samples : []));
  }
  const summaries = game.state.beavers.map((b) => ({
    slot: b.slot,
    score: b.score,
    bestHaul: b.metrics.bestHaul,
    deposits: b.metrics.deposits,
    bridgesBuilt: b.metrics.bridgesBuilt,
    bumps: b.metrics.bumps,
    logsLost: b.metrics.logsLost,
    firstDepositTick: b.metrics.firstDepositTick,
  }));
  return { summaries, events, presses: brains.map((brain) => brain.presses), chases: brains.map((brain) => brain.chases) };
};
