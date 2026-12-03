import type { GameEvent, InputSample, RunSummary } from '../contracts/engine.ts';
import type { DailyManifest, Position } from '../contracts/manifest.ts';
import { buildTarget, createGame, stepGame, summarizeRun } from '../game/index.ts';

/**
 * A deterministic autopilot that plays a strategy plan through the real
 * engine and records the exact 600-sample transcript it fed in.
 *
 * Every decision reads the live game state. Navigation follows a
 * shortest 4-connected tile path to the target (bridge cells count only
 * once open) and aims at the farthest waypoint the player's collision box
 * can reach in a straight line, so routes cut corners like a person would.
 * Directions come from the committed direction table by integer dot
 * product: no trigonometry, so the transcript is identical everywhere.
 *
 * Time keeping is conservative: whenever the train is not empty and the
 * remaining ticks barely cover an upper bound of the walk home plus the
 * plan's margin, the pilot heads home. Work is bounded by the 600 samples
 * and by caps on planning, and nothing reads a clock.
 */

export type TripStyle =
  /** Best logs-per-tick trip, filling by nearest neighbour; may bank early. */
  | 'rate'
  /** Logs nearest the lodge first; banks every few logs, or sooner when home is nearer than the next log. */
  | 'nearby'
  /** Nearest log first, always fills the train before going home. */
  | 'capacity'
  /** Empties the plan's grove first (nearest grove log, then grove neighbours). */
  | 'grove';

export type BuildTiming = 'first-chance' | 'after-first-deposit';

export type StrategyPlan = {
  /** Stable strategy name, reported as RouteResult.strategy. */
  name: string;
  /** Bridges to build, in order. */
  builds: readonly string[];
  timing: BuildTiming;
  trips: TripStyle;
  /** Log IDs a 'grove' plan harvests first. */
  grove: readonly string[];
  /** Extra ticks kept in hand when deciding to head home. */
  marginTicks: number;
};

export type RouteMark =
  | { type: 'deposit'; tick: number; count: number; x: number; y: number }
  | { type: 'build'; tick: number; bridgeId: string; x: number; y: number };

export type AutopilotRun = {
  plan: StrategyPlan;
  frames: InputSample[];
  summary: RunSummary;
  /** Player centre before the first sample and after every sample (601 points). */
  path: { x: number; y: number }[];
  marks: RouteMark[];
  /** Planned bridges the pilot could not build (unreachable or unaffordable in time). */
  skippedBridges: string[];
  /** Bridges open at the end of the run, in ID order. */
  openBridges: string[];
};

/** Ticks of slack added to every walk-home estimate (one sample of drift plus rounding). */
const HOME_SAFETY_TICKS = 9;
/** How many path tiles ahead the pilot looks for a straight, clear line. */
const LOOKAHEAD_TILES = 8;
/** Only the nearest logs are tried as the first log of a 'rate' trip. */
const FIRST_LOG_CANDIDATES = 24;
/** Samples without getting closer before a target is abandoned. */
const PATIENCE_SAMPLES = 40;
/** 'nearby' trips bank once the train holds this many logs. */
export const NEARBY_BATCH = 4;

export const runAutopilot = (manifest: DailyManifest, plan: StrategyPlan): AutopilotRun => {
  const game = createGame(manifest);
  const { state, context } = game;
  const { rules } = context;
  const size = rules.tileSize;
  const side = rules.worldTiles;
  const radius = rules.playerRadius;
  const capacity = rules.carryLimit;
  const ticksPerTile = size / rules.speedPerTick;
  const idle = rules.idleDirection;

  const frames: InputSample[] = [];
  const path = [{ x: state.playerX, y: state.playerY }];
  const marks: RouteMark[] = [];
  const skippedBridges: string[] = [];
  const abandoned = new Set<string>();
  const logs = new Map(manifest.logs.map((log) => [log.id, log]));
  const groveSet = new Set(plan.grove);

  const tileOf = (x: number, y: number): number => Math.floor(y / size) * side + Math.floor(x / size);
  const logTile = new Map(manifest.logs.map((log) => [log.id, tileOf(log.positionX, log.positionY)]));
  const lodgeTile = tileOf(manifest.lodge.positionX, manifest.lodge.positionY);
  const centreOf = (tile: number): { x: number; y: number } => ({
    x: (tile % side) * size + size / 2,
    y: Math.floor(tile / side) * size + size / 2,
  });
  const here = (): number => tileOf(state.playerX, state.playerY);
  const full = (): boolean => frames.length >= rules.inputSamples;
  const ticksLeft = (): number => rules.durationTicks - state.tick;

  // ------------------------------------------------------------ distances

  // Distance fields per target tile, kept per set of open bridges (the
  // only thing that changes the blocked map). bridgesBuilt only grows when a
  // bridge opens, so it tells when to switch sets.
  const fieldSets = new Map<string, (Int32Array | undefined)[]>();
  let fieldsFor = -1;
  let fields: (Int32Array | undefined)[] = [];
  /**
   * Tiles any part of which lies inside the lodge's deposit zone. A pilot
   * carrying logs for a bridge routes around them, or the engine would bank
   * the logs on the way.
   */
  const bankRange = manifest.lodge.bankRadius * manifest.lodge.bankRadius;
  const bankZone = new Uint8Array(side * side);
  for (let i = 0; i < side * side; i += 1) {
    const nx = Math.min(Math.max(manifest.lodge.positionX, (i % side) * size), (i % side + 1) * size);
    const ny = Math.min(Math.max(manifest.lodge.positionY, Math.floor(i / side) * size), (Math.floor(i / side) + 1) * size);
    bankZone[i] = (nx - manifest.lodge.positionX) ** 2 + (ny - manifest.lodge.positionY) ** 2 <= bankRange ? 1 : 0;
  }
  /**
   * Tile steps from every tile to `target` over tiles passable right now
   * (and, with `avoid`, outside the deposit zone); -1 if unreachable.
   */
  const field = (target: number, avoid = false): Int32Array => {
    if (state.metrics.bridgesBuilt !== fieldsFor) {
      fieldsFor = state.metrics.bridgesBuilt;
      const key = Object.keys(state.bridges)
        .filter((id) => state.bridges[id] === 'OPEN')
        .join(',');
      fields = fieldSets.get(key) ?? [];
      fieldSets.set(key, fields);
    }
    const slot = avoid ? target + side * side : target;
    const cached = fields[slot];
    if (cached) return cached;
    const open = (n: number): boolean => context.blocked[n] === 0 && !(avoid && bankZone[n] === 1 && n !== target);
    const dist = new Int32Array(side * side).fill(-1);
    if (context.blocked[target] === 0) {
      dist[target] = 0;
      const queue = [target];
      for (let head = 0; head < queue.length; head += 1) {
        const at = queue[head]!;
        const x = at % side;
        const next = [x < side - 1 ? at + 1 : -1, x > 0 ? at - 1 : -1, at + side < side * side ? at + side : -1, at - side];
        for (const n of next) {
          if (n >= 0 && dist[n] === -1 && open(n)) {
            dist[n] = dist[at]! + 1;
            queue.push(n);
          }
        }
      }
    }
    fields[slot] = dist;
    return dist;
  };
  const steps = (from: number, to: number): number => field(to)[from]!;
  const homeTicks = (tile: number): number => {
    const d = steps(tile, lodgeTile);
    return d < 0 ? Number.POSITIVE_INFINITY : (d + 1) * ticksPerTile + HOME_SAFETY_TICKS;
  };
  const mustHeadHome = (): boolean =>
    state.carried.length > 0 && ticksLeft() <= homeTicks(here()) + plan.marginTicks;

  // ------------------------------------------------------------ input

  const push = (direction: number, build = false): void => {
    const frame: InputSample = { sample: frames.length, direction, build };
    frames.push(frame);
    for (let i = 0; i < rules.ticksPerSample; i += 1) {
      const events: GameEvent[] = stepGame(game, i === 0 ? frame : null);
      for (const event of events) {
        if (event.type === 'deposit') {
          marks.push({ type: 'deposit', tick: event.tick, count: event.count, x: state.playerX, y: state.playerY });
        } else if (event.type === 'buildStart') {
          marks.push({ type: 'build', tick: event.tick, bridgeId: event.bridgeId, x: state.playerX, y: state.playerY });
        }
      }
    }
    path.push({ x: state.playerX, y: state.playerY });
  };

  /** The table direction closest to (dx, dy), by integer dot product; lowest index wins ties. */
  const directionToward = (dx: number, dy: number): number => {
    if (dx === 0 && dy === 0) return idle;
    let best = idle;
    let bestDot = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < rules.directionCount; i += 1) {
      const [vx, vy] = rules.directions[i]!;
      const dot = vx * dx + vy * dy;
      if (dot > bestDot) {
        bestDot = dot;
        best = i;
      }
    }
    return best;
  };

  // ------------------------------------------------------------ navigation

  const boxClear = (x: number, y: number): boolean => {
    const left = Math.floor((x - radius) / size);
    const right = Math.floor((x + radius - 1) / size);
    const top = Math.floor((y - radius) / size);
    const bottom = Math.floor((y + radius - 1) / size);
    if (left < 0 || top < 0 || right >= side || bottom >= side) return false;
    for (let row = top; row <= bottom; row += 1) {
      for (let col = left; col <= right; col += 1) if (context.blocked[row * side + col] !== 0) return false;
    }
    return true;
  };
  /**
   * The collision box can travel straight from here to (x, y), checked
   * every 64 units; with `avoid`, the centre also stays out of the deposit zone.
   */
  const lineClear = (x: number, y: number, avoid: boolean): boolean => {
    const dx = x - state.playerX;
    const dy = y - state.playerY;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 64));
    for (let i = 1; i <= n; i += 1) {
      const px = state.playerX + Math.round((dx * i) / n);
      const py = state.playerY + Math.round((dy * i) / n);
      if (!boxClear(px, py)) return false;
      if (avoid && (px - manifest.lodge.positionX) ** 2 + (py - manifest.lodge.positionY) ** 2 <= bankRange) return false;
    }
    return true;
  };
  const aimFor = (
    target: { x: number; y: number },
    targetTile: number,
    recentre: boolean,
    avoid: boolean
  ): { x: number; y: number } => {
    const start = here();
    if (start === targetTile) return target;
    if (recentre) return centreOf(start);
    const dist = field(targetTile, avoid);
    const waypoints: number[] = [];
    let at = start;
    while (waypoints.length < LOOKAHEAD_TILES && dist[at]! > 0) {
      const x = at % side;
      const options = [x < side - 1 ? at + 1 : -1, x > 0 ? at - 1 : -1, at + side < side * side ? at + side : -1, at - side];
      const next = options.find((n) => n >= 0 && dist[n] === dist[at]! - 1);
      if (next === undefined) break;
      waypoints.push(next);
      at = next;
    }
    if (waypoints.length > 0 && waypoints[waypoints.length - 1] === targetTile && lineClear(target.x, target.y, avoid)) return target;
    for (let i = waypoints.length - 1; i >= 0; i -= 1) {
      const point = centreOf(waypoints[i]!);
      if (lineClear(point.x, point.y, avoid)) return point;
    }
    return centreOf(start);
  };

  type Arrival = 'done' | 'late' | 'stuck' | 'time';
  /**
   * Walks toward `target` until `done()`. With `watchClock` it stops when it
   * is time to head home; with `keepLogs` it routes around the deposit zone
   * while carrying (unless it is already inside it).
   */
  const goTo = (target: Position, done: () => boolean, watchClock: boolean, keepLogs = false): Arrival => {
    const point = { x: target.positionX, y: target.positionY };
    const targetTile = tileOf(point.x, point.y);
    let best = Number.POSITIVE_INFINITY;
    let since = 0;
    let stalls = 0;
    while (!full()) {
      if (done()) return 'done';
      if (watchClock && mustHeadHome()) return 'late';
      const avoid = keepLogs && state.carried.length > 0 && bankZone[here()] === 0;
      const d = field(targetTile, avoid)[here()]!;
      if (d < 0) return 'stuck';
      if (d < best) {
        best = d;
        since = 0;
      } else if ((since += 1) > PATIENCE_SAMPLES) return 'stuck';
      const aim = aimFor(point, targetTile, stalls > 0, avoid);
      const direction = directionToward(aim.x - state.playerX, aim.y - state.playerY);
      const [bx, by] = [state.playerX, state.playerY];
      push(direction);
      stalls = direction !== idle && bx === state.playerX && by === state.playerY ? stalls + 1 : 0;
      if (stalls > 8) return 'stuck';
    }
    return done() ? 'done' : 'time';
  };

  const goHome = (): Arrival => goTo(manifest.lodge, () => state.carried.length === 0, false);
  const idleOut = (): void => {
    while (!full()) push(idle);
  };

  // ------------------------------------------------------------ planning

  const available = (): string[] => {
    const from = here();
    return state.worldLogs.filter((id) => !abandoned.has(id) && steps(from, logTile.get(id)!) >= 0);
  };
  const tripFits = (walkTiles: number, endTile: number): boolean => {
    const home = steps(endTile, lodgeTile);
    return home >= 0 && (walkTiles + home + 1) * ticksPerTile + HOME_SAFETY_TICKS + plan.marginTicks <= ticksLeft();
  };
  /** Nearest log to `tile` among `pool` (tile steps, then ID). */
  const nearest = (tile: number, pool: Iterable<string>): [string, number] | null => {
    let found: [string, number] | null = null;
    for (const id of pool) {
      const d = steps(tile, logTile.get(id)!);
      if (d >= 0 && (found === null || d < found[1] || (d === found[1] && id < found[0]))) found = [id, d];
    }
    return found;
  };

  /** Extends a trip from `first` by nearest neighbour; returns every prefix that still fits in time. */
  const chainFrom = (first: string, pool: readonly string[], room: number, stopWhen?: (at: number, d: number) => boolean) => {
    const prefixes: { logs: string[]; walk: number; end: number }[] = [];
    const left = new Set(pool);
    left.delete(first);
    let at = here();
    let walk = steps(at, logTile.get(first)!);
    if (walk < 0) return prefixes;
    at = logTile.get(first)!;
    const trip = [first];
    if (!tripFits(walk, at)) return prefixes;
    prefixes.push({ logs: [...trip], walk, end: at });
    while (trip.length < room) {
      const preferred = plan.trips === 'grove' ? [...left].filter((id) => groveSet.has(id)) : [];
      const next = nearest(at, preferred.length > 0 ? preferred : left);
      if (next === null) break;
      if (stopWhen && stopWhen(at, next[1])) break;
      walk += next[1];
      at = logTile.get(next[0])!;
      trip.push(next[0]);
      left.delete(next[0]);
      if (!tripFits(walk, at)) break;
      prefixes.push({ logs: [...trip], walk, end: at });
    }
    return prefixes;
  };

  /**
   * The next trip as an ordered list of logs; empty means go home (or
   * nothing worth doing). Logs in `reserved` stay on the map for a bridge
   * the plan builds after its first deposit.
   */
  const planTrip = (reserved: ReadonlySet<string>): string[] => {
    const pool = available().filter((id) => !reserved.has(id));
    const room = capacity - state.carried.length;
    if (room <= 0 || pool.length === 0) return [];
    const start = here();
    const longest = (prefixes: { logs: string[] }[]): string[] => prefixes[prefixes.length - 1]?.logs ?? [];

    const groveLeft = pool.filter((id) => groveSet.has(id));
    const style = plan.trips === 'grove' && groveLeft.length === 0 ? 'rate' : plan.trips;
    if (style === 'capacity') {
      const first = nearest(start, pool);
      return first ? longest(chainFrom(first[0], pool, room)) : [];
    }
    if (style === 'grove') {
      const first = nearest(start, groveLeft)!;
      return longest(chainFrom(first[0], pool, room));
    }
    if (style === 'nearby') {
      let first: [string, number] | null = null;
      for (const id of pool) {
        const d = steps(logTile.get(id)!, lodgeTile);
        if (d >= 0 && (first === null || d < first[1] || (d === first[1] && id < first[0]))) first = [id, d];
      }
      if (first === null) return [];
      const batch = Math.min(room, Math.max(1, NEARBY_BATCH - state.carried.length));
      return longest(chainFrom(first[0], pool, batch, (at, d) => d > steps(at, lodgeTile)));
    }
    // 'rate': the trip with the most logs per tick, against simply banking what is carried.
    let bestRate = state.carried.length > 0 ? state.carried.length / ((steps(start, lodgeTile) + 1) * ticksPerTile) : -1;
    let bestTrip: string[] = [];
    const candidates = pool
      .map((id) => [id, steps(start, logTile.get(id)!)] as const)
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, FIRST_LOG_CANDIDATES);
    for (const [first] of candidates) {
      for (const prefix of chainFrom(first, pool, room)) {
        const home = steps(prefix.end, lodgeTile);
        const rate = (state.carried.length + prefix.logs.length) / ((prefix.walk + home + 1) * ticksPerTile);
        if (rate > bestRate) {
          bestRate = rate;
          bestTrip = prefix.logs;
        }
      }
    }
    return bestTrip;
  };

  /** Collects `trip` in order; stops early when full or when it is time to head home. */
  const runTrip = (trip: readonly string[]): void => {
    for (const id of trip) {
      if (full() || state.carried.length >= capacity) return;
      if (!state.worldLogs.includes(id)) continue;
      const log = logs.get(id)!;
      const result = goTo(log, () => !state.worldLogs.includes(id) || state.carried.length >= capacity, true);
      if (result === 'stuck') abandoned.add(id);
      if (result === 'late' || result === 'time') return;
    }
  };

  // ------------------------------------------------------------ building

  const bridgeState = (id: string): string | undefined => state.bridges[id];
  const attemptBuild = (bridgeId: string): void => {
    const bridge = manifest.bridges.find((b) => b.id === bridgeId);
    if (!bridge || bridgeState(bridgeId) !== 'CLOSED') {
      skippedBridges.push(bridgeId);
      return;
    }
    const anchorTiles = bridge.anchors.map((anchor) => tileOf(anchor.positionX, anchor.positionY));
    const reachableAnchor = (): number => {
      let best = -1;
      bridge.anchors.forEach((_, i) => {
        const d = steps(here(), anchorTiles[i]!);
        if (d >= 0 && (best < 0 || d < steps(here(), anchorTiles[best]!))) best = i;
      });
      return best;
    };
    if (reachableAnchor() < 0) {
      skippedBridges.push(bridgeId);
      return;
    }
    // Gather the cost on the way: each next log minimizes the detour to the nearest anchor.
    while (state.carried.length < bridge.cost && !full()) {
      const pool = available();
      let pick: string | null = null;
      let best = Number.POSITIVE_INFINITY;
      for (const id of pool) {
        const tile = logTile.get(id)!;
        const toLog = steps(here(), tile);
        const onward = Math.min(...anchorTiles.map((anchor) => steps(tile, anchor)).filter((d) => d >= 0));
        if (toLog < 0 || !Number.isFinite(onward)) continue;
        if (toLog + onward < best || (toLog + onward === best && pick !== null && id < pick)) {
          best = toLog + onward;
          pick = id;
        }
      }
      if (pick === null) {
        skippedBridges.push(bridgeId);
        return;
      }
      const result = goTo(logs.get(pick)!, () => !state.worldLogs.includes(pick), true, true);
      if (result === 'stuck') abandoned.add(pick);
      if (result === 'late' || result === 'time') {
        skippedBridges.push(bridgeId);
        return;
      }
    }
    const index = reachableAnchor();
    if (index < 0 || full()) {
      skippedBridges.push(bridgeId);
      return;
    }
    const anchor = bridge.anchors[index]!;
    const reach = (rules.bridgeActivation - rules.speedPerTick) ** 2;
    const atAnchor = (): boolean =>
      (anchor.positionX - state.playerX) ** 2 + (anchor.positionY - state.playerY) ** 2 <= reach &&
      buildTarget(game)?.bridgeId === bridgeId;
    if (goTo(anchor, atAnchor, true, true) !== 'done' || full()) {
      skippedBridges.push(bridgeId);
      return;
    }
    push(idle, true);
    if (bridgeState(bridgeId) !== 'BUILDING') {
      skippedBridges.push(bridgeId);
      return;
    }
    while (state.construction !== null && !full()) push(idle);
  };

  /** The `count` available logs nearest the bridge's anchors, kept back to pay for it. */
  const reserveFor = (bridgeId: string, count: number): Set<string> => {
    const bridge = manifest.bridges.find((b) => b.id === bridgeId);
    if (!bridge || count <= 0) return new Set();
    const anchors = bridge.anchors.map((anchor) => tileOf(anchor.positionX, anchor.positionY));
    const byDistance = available()
      .map((id) => {
        const d = anchors.map((anchor) => steps(logTile.get(id)!, anchor)).filter((v) => v >= 0);
        return [id, d.length > 0 ? Math.min(...d) : Number.POSITIVE_INFINITY] as const;
      })
      .filter(([, d]) => Number.isFinite(d))
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    return new Set(byDistance.slice(0, count).map(([id]) => id));
  };

  // ------------------------------------------------------------ the round

  const pending = [...plan.builds];
  const costOf = (id: string): number => manifest.bridges.find((bridge) => bridge.id === id)?.cost ?? 0;
  for (let round = 0; round < 4 * rules.inputSamples && !full(); round += 1) {
    if (mustHeadHome()) {
      if (goHome() !== 'done') break;
      continue;
    }
    const next = pending[0];
    // An after-deposit plan banks one load first but keeps the bridge's cost
    // on the map; if that leaves nothing to bank, it builds straight away.
    const waiting = next !== undefined && plan.timing === 'after-first-deposit' && state.metrics.deposits === 0;
    const reserved = waiting ? reserveFor(next, costOf(next) - state.carried.length) : new Set<string>();
    if (next !== undefined && (!waiting || available().length <= reserved.size)) {
      pending.shift();
      attemptBuild(next);
      continue;
    }
    if (state.carried.length >= capacity) {
      if (goHome() !== 'done') break;
      continue;
    }
    const trip = planTrip(reserved);
    if (trip.length === 0) {
      if (state.carried.length > 0 && goHome() === 'done') continue;
      break;
    }
    runTrip(trip);
    if (state.carried.length > 0 && goHome() !== 'done') break;
  }
  skippedBridges.push(...pending);
  idleOut();

  return {
    plan,
    frames,
    summary: summarizeRun(game),
    path,
    marks,
    skippedBridges,
    openBridges: Object.keys(state.bridges).filter((id) => state.bridges[id] === 'OPEN'),
  };
};
