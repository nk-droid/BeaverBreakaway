import { canonicalHash } from '../../contracts/canonical.ts';
import type { BridgeState, InputSample } from '../../contracts/engine.ts';
import {
  LIVE_RULES,
  RULES_LIVE,
  type LiveBeaverState,
  type LiveEvent,
  type LiveGame,
  type LiveGameState,
  type LiveLog,
  type LiveReplayResult,
  type LiveSlotSummary,
} from '../../contracts/live.ts';
import type { BridgeSpec, DailyManifest } from '../../contracts/manifest.ts';
import { RULES, RULES_V1, isWalkableTile, type Rules } from '../../contracts/rules.ts';
import { moveBox } from '../movement.ts';
import { reachableTiles, spawnPoints, tileAt, type Point } from './terrain.ts';

/**
 * The bb-live-1 multi-beaver engine (contract C7, D-037). It plays a
 * bb-rules-1 daily map with bb-rules-1 movement, collision, collection,
 * building and banking per beaver, plus shared logs and bridges, rotating
 * priority and bumps. Per-tick order (tick t, n beavers, P(t) = slots
 * rotated by floor(t/3) % n):
 *  1. On sample ticks read each slot's sample; null repeats the slot's
 *     direction without a build.
 *  2. In P(t) order: construction countdown (opening bridges) or movement.
 *  3. Bumps for overlapping pairs a<b in ascending order, then every
 *     cooldown decreases by one.
 *  4. Collection in P(t) order, ascending log ID, skipping locked logs.
 *  5. Build presses in P(t) order on the shared bridges.
 *  6. Deposits in P(t) order, each into its own beaver's score.
 *  7. tick += 1; finished at durationTicks.
 * Every stable order is ascending ID by UTF-16 code unit (D-021). Every
 * event's tick is the index of the tick that produced it.
 */

/** bb-live-1 extends the geometry and constants of this base rules version. */
export const LIVE_BASE_RULES: Rules = RULES[RULES_V1];

const SAMPLE_TICKS = LIVE_BASE_RULES.ticksPerSample;

/**
 * Where scattered logs aim, relative to the contact point (about 1.5 tiles,
 * alternating sides so a train spreads out). Log k of a bump uses entry
 * (t + k) % 8; the landing is the nearest legal tile centre to that target.
 */
export const SCATTER_OFFSETS: readonly (readonly [number, number])[] = [
  [1536, 0],
  [-1536, 0],
  [0, 1536],
  [0, -1536],
  [1086, 1086],
  [-1086, -1086],
  [1086, -1086],
  [-1086, 1086],
];

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const squared = (dx: number, dy: number): number => dx * dx + dy * dy;
const sign = (v: number): number => (v > 0 ? 1 : v < 0 ? -1 : 0);

/** Eight-way unit knockback vector along the pair separation axis (a -> b). */
const knockbackVector = (a: LiveBeaverState, b: LiveBeaverState): Point => {
  let dx = b.playerX - a.playerX;
  const dy = b.playerY - a.playerY;
  if (dx === 0 && dy === 0) dx = 1;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const mag = LIVE_RULES.bumpKnockback;
  const diag = Math.round((mag * 181) / 256);
  if (ax >= ay * 2) return { x: sign(dx) * mag, y: 0 };
  if (ay >= ax * 2) return { x: 0, y: sign(dy) * mag };
  return { x: sign(dx) * diag, y: sign(dy) * diag };
};

/** Clockwise 8-way unit sector around the compass: 0=E, 1=SE, 2=S, ..., 7=NE. */
const CLOCKWISE_SCATTER: readonly (readonly [number, number])[] = [
  [1536, 0],
  [1086, 1086],
  [0, 1536],
  [-1086, 1086],
  [-1536, 0],
  [-1086, -1086],
  [0, -1536],
  [1086, -1086],
];

const sectorOf = (vx: number, vy: number): number => {
  if (vx > 0 && vy === 0) return 0;
  if (vx > 0 && vy > 0) return 1;
  if (vx === 0 && vy > 0) return 2;
  if (vx < 0 && vy > 0) return 3;
  if (vx < 0 && vy === 0) return 4;
  if (vx < 0 && vy < 0) return 5;
  if (vx === 0 && vy < 0) return 6;
  return 7;
};

const FAN_ORDER = [0, 1, 7, 2, 6, 3, 5, 4] as const;

const isDirection = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= LIVE_BASE_RULES.idleDirection;

/** Rotated priority: the slot at position `i` of P(t). */
export const priorityOrder = (tick: number, players: number): number[] => {
  const shift = Math.floor(tick / SAMPLE_TICKS) % players;
  return Array.from({ length: players }, (_, i) => (shift + i) % players);
};

const newBeaver = (slot: number, at: Point): LiveBeaverState => ({
  slot,
  playerX: at.x,
  playerY: at.y,
  direction: LIVE_BASE_RULES.idleDirection,
  facing: 64,
  carried: [],
  banked: [],
  score: 0,
  construction: null,
  bumpCooldown: 0,
  metrics: { pickups: 0, deposits: 0, bestHaul: 0, bridgesBuilt: 0, bumps: 0, logsLost: 0, firstDepositTick: null },
});

const terrain = (manifest: DailyManifest, rules: Rules): Uint8Array => {
  const cells = rules.worldTiles * rules.worldTiles;
  const blocked = new Uint8Array(cells);
  for (let i = 0; i < cells; i += 1) {
    const tile = manifest.world.tiles[i];
    blocked[i] = tile !== undefined && isWalkableTile(tile) ? 0 : 1;
  }
  return blocked;
};

/**
 * Fresh match at tick 0 with `players` beavers (1..maxPlayers) at the
 * spiral spawn points. Throws on a manifest that is not a bb-rules-1 map,
 * a bad player count, or a map without enough legal spawn points.
 */
export const createLiveGame = (manifest: DailyManifest, players: number): LiveGame => {
  if (manifest.rulesVersion !== LIVE_BASE_RULES.version) {
    throw new Error(`${RULES_LIVE} plays ${LIVE_BASE_RULES.version} maps, not ${String(manifest.rulesVersion)}`);
  }
  if (!Number.isInteger(players) || players < 1 || players > LIVE_RULES.maxPlayers) {
    throw new Error(`A live match has 1-${LIVE_RULES.maxPlayers} players, not ${players}`);
  }
  const rules = LIVE_BASE_RULES;
  const blocked = terrain(manifest, rules);
  const start = { x: manifest.playerStart.positionX, y: manifest.playerStart.positionY };
  const beavers = spawnPoints(rules, blocked, start, players).map((at, slot) => newBeaver(slot, at));
  const bridges: Record<string, BridgeState> = {};
  for (const id of manifest.bridges.map((bridge) => bridge.id).sort(compareIds)) bridges[id] = 'CLOSED';
  const state: LiveGameState = {
    rulesVersion: RULES_LIVE,
    contentHash: manifest.contentHash,
    tick: 0,
    finished: false,
    beavers,
    worldLogs: manifest.logs
      .map((log) => ({ id: log.id, x: log.positionX, y: log.positionY, lockedUntil: 0 }))
      .sort((a, b) => compareIds(a.id, b.id)),
    spent: [],
    bridges,
    bridgeBuilders: {},
  };
  return { manifest, players, state, blocked };
};

// ---------------------------------------------------------------- per-beaver steps (as solo)

const advanceConstruction = (game: LiveGame, beaver: LiveBeaverState, tick: number, events: LiveEvent[]): void => {
  const construction = beaver.construction;
  if (construction === null) return;
  construction.ticksLeft -= 1;
  if (construction.ticksLeft > 0) return;
  game.state.bridges[construction.bridgeId] = 'OPEN';
  const spec = game.manifest.bridges.find((bridge) => bridge.id === construction.bridgeId);
  for (const cell of spec?.cells ?? []) game.blocked[cell] = 0;
  beaver.construction = null;
  beaver.metrics.bridgesBuilt += 1;
  events.push({ type: 'bridgeOpen', tick, slot: beaver.slot, bridgeId: construction.bridgeId });
};

const move = (game: LiveGame, beaver: LiveBeaverState): void => {
  const rules = LIVE_BASE_RULES;
  if (beaver.direction === rules.idleDirection) return;
  const vector = rules.directions[beaver.direction];
  if (vector === undefined) return;
  const next = moveBox(rules, game.blocked, beaver.playerX, beaver.playerY, vector[0], vector[1]);
  beaver.playerX = next.x;
  beaver.playerY = next.y;
};

const collect = (game: LiveGame, beaver: LiveBeaverState, tick: number, events: LiveEvent[]): void => {
  const limit = LIVE_BASE_RULES.carryLimit;
  const world = game.state.worldLogs;
  if (beaver.carried.length >= limit || world.length === 0) return;
  const reach = LIVE_BASE_RULES.pickupRadius * LIVE_BASE_RULES.pickupRadius;
  let i = 0;
  while (i < world.length && beaver.carried.length < limit) {
    const log = world[i]!;
    if (log.lockedUntil > tick || squared(log.x - beaver.playerX, log.y - beaver.playerY) > reach) {
      i += 1;
      continue;
    }
    world.splice(i, 1);
    beaver.carried.push(log.id);
    beaver.metrics.pickups += 1;
    events.push({ type: 'pickup', tick, slot: beaver.slot, logId: log.id, carried: beaver.carried.length });
    if (beaver.carried.length === limit) events.push({ type: 'capacityReached', tick, slot: beaver.slot });
  }
};

/**
 * Among bridges in `status` with an anchor within activation distance of the
 * beaver: the nearest anchor, then the lower bridge ID. With CLOSED this is
 * exactly solo step 5's rule.
 */
const nearestBridge = (game: LiveGame, beaver: LiveBeaverState, status: BridgeState): BridgeSpec | null => {
  const reach = LIVE_BASE_RULES.bridgeActivation * LIVE_BASE_RULES.bridgeActivation;
  let best: BridgeSpec | null = null;
  let bestDistance = 0;
  for (const bridge of game.manifest.bridges) {
    if (game.state.bridges[bridge.id] !== status) continue;
    for (const anchor of bridge.anchors) {
      const distance = squared(anchor.positionX - beaver.playerX, anchor.positionY - beaver.playerY);
      if (distance > reach) continue;
      if (best === null || distance < bestDistance || (distance === bestDistance && compareIds(bridge.id, best.id) < 0)) {
        best = bridge;
        bestDistance = distance;
      }
    }
  }
  return best;
};

/**
 * A press targets the nearest CLOSED bridge in reach. Only when there is
 * none does a BUILDING bridge in reach (always another beaver's: a beaver
 * that is building cannot press) make it fail with TAKEN (D-040).
 */
const build = (game: LiveGame, beaver: LiveBeaverState, tick: number, events: LiveEvent[]): void => {
  const slot = beaver.slot;
  const bridge = nearestBridge(game, beaver, 'CLOSED');
  if (bridge === null) {
    const taken = nearestBridge(game, beaver, 'BUILDING');
    events.push(
      taken === null
        ? { type: 'buildFail', tick, slot, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 }
        : { type: 'buildFail', tick, slot, reason: 'TAKEN', bridgeId: taken.id, need: 0 }
    );
    return;
  }
  const carried = beaver.carried.length;
  if (carried < bridge.cost) {
    events.push({ type: 'buildFail', tick, slot, reason: 'NEED_LOGS', bridgeId: bridge.id, need: bridge.cost - carried });
    return;
  }
  const { state } = game;
  state.spent.push(...beaver.carried.splice(carried - bridge.cost, bridge.cost));
  state.bridges[bridge.id] = 'BUILDING';
  state.bridgeBuilders[bridge.id] = slot;
  beaver.construction = { bridgeId: bridge.id, ticksLeft: LIVE_BASE_RULES.buildTicks };
  events.push({ type: 'buildStart', tick, slot, bridgeId: bridge.id, cost: bridge.cost });
};

const deposit = (game: LiveGame, beaver: LiveBeaverState, tick: number, events: LiveEvent[]): void => {
  const count = beaver.carried.length;
  if (count === 0) return;
  const lodge = game.manifest.lodge;
  if (squared(lodge.positionX - beaver.playerX, lodge.positionY - beaver.playerY) > lodge.bankRadius * lodge.bankRadius) {
    return;
  }
  beaver.banked.push(...beaver.carried.splice(0, count));
  beaver.score += count;
  const metrics = beaver.metrics;
  metrics.deposits += 1;
  if (count > metrics.bestHaul) metrics.bestHaul = count;
  if (metrics.firstDepositTick === null) metrics.firstDepositTick = tick;
  events.push({ type: 'deposit', tick, slot: beaver.slot, count, score: beaver.score });
};

// ---------------------------------------------------------------- bumps (step 3)

const inSafeZone = (game: LiveGame, beaver: LiveBeaverState): boolean => {
  const lodge = game.manifest.lodge;
  const safe = LIVE_RULES.lodgeSafeRadius;
  return squared(lodge.positionX - beaver.playerX, lodge.positionY - beaver.playerY) <= safe * safe;
};

const boxesOverlap = (a: LiveBeaverState, b: LiveBeaverState): boolean => {
  const width = 2 * LIVE_BASE_RULES.playerRadius;
  return Math.abs(a.playerX - b.playerX) < width && Math.abs(a.playerY - b.playerY) < width;
};

/**
 * The landing tile centre for one scattered log: among tiles reachable from
 * the contact tile whose centre is at least scatterMinDistance from the
 * contact point, outside the lodge's safe radius (so also its bank zone)
 * and not already holding a log, the one nearest `target` (lower tile index
 * on ties). Null if no tile qualifies.
 */
const landing = (
  game: LiveGame,
  reach: Uint8Array,
  occupied: Uint8Array,
  contact: Point,
  target: Point
): { tile: number; x: number; y: number } | null => {
  const rules = LIVE_BASE_RULES;
  const size = rules.tileSize;
  const side = rules.worldTiles;
  const lodge = game.manifest.lodge;
  const minimum = LIVE_RULES.scatterMinDistance * LIVE_RULES.scatterMinDistance;
  const safe = LIVE_RULES.lodgeSafeRadius * LIVE_RULES.lodgeSafeRadius;
  let best: { tile: number; x: number; y: number } | null = null;
  let bestDistance = 0;
  for (let tile = 0; tile < reach.length; tile += 1) {
    if (reach[tile] !== 1 || occupied[tile] === 1) continue;
    const col = tile % side;
    const x = col * size + size / 2;
    const y = ((tile - col) / side) * size + size / 2;
    if (squared(x - contact.x, y - contact.y) < minimum) continue;
    if (squared(x - lodge.positionX, y - lodge.positionY) <= safe) continue;
    const distance = squared(x - target.x, y - target.y);
    if (best === null || distance < bestDistance) {
      best = { tile, x, y };
      bestDistance = distance;
    }
  }
  return best;
};

const insertLog = (world: LiveLog[], log: LiveLog): void => {
  let i = 0;
  while (i < world.length && compareIds(world[i]!.id, log.id) < 0) i += 1;
  world.splice(i, 0, log);
};

const bump = (game: LiveGame, a: LiveBeaverState, b: LiveBeaverState, tick: number, events: LiveEvent[]): void => {
  const contact = { x: Math.floor((a.playerX + b.playerX) / 2), y: Math.floor((a.playerY + b.playerY) / 2) };
  const push = knockbackVector(a, b);
  events.push({ type: 'bump', tick, slots: [a.slot, b.slot], x: contact.x, y: contact.y });
  a.bumpCooldown = LIVE_RULES.bumpCooldownTicks;
  b.bumpCooldown = LIVE_RULES.bumpCooldownTicks;
  a.metrics.bumps += 1;
  b.metrics.bumps += 1;

  const rules = LIVE_BASE_RULES;
  if (a.construction === null) {
    const nextA = moveBox(rules, game.blocked, a.playerX, a.playerY, -push.x, -push.y);
    a.playerX = nextA.x;
    a.playerY = nextA.y;
  }
  if (b.construction === null) {
    const nextB = moveBox(rules, game.blocked, b.playerX, b.playerY, push.x, push.y);
    b.playerX = nextB.x;
    b.playerY = nextB.y;
  }

  if (a.carried.length === 0 && b.carried.length === 0) return;

  const reach = reachableTiles(rules, game.blocked, tileAt(rules, contact.x, contact.y));
  const occupied = new Uint8Array(reach.length);
  for (const log of game.state.worldLogs) {
    const tile = tileAt(rules, log.x, log.y);
    const col = tile % rules.worldTiles;
    const row = (tile - col) / rules.worldTiles;
    if (tile >= 0 && log.x === col * rules.tileSize + rules.tileSize / 2 && log.y === row * rules.tileSize + rules.tileSize / 2) {
      occupied[tile] = 1;
    }
  }
  const pairs: readonly [LiveBeaverState, number][] = [
    [a, sectorOf(-push.x, -push.y)],
    [b, sectorOf(push.x, push.y)],
  ];
  for (const [beaver, baseSector] of pairs) {
    const dropped: { id: string; x: number; y: number }[] = [];
    let attempt = 0;
    while (dropped.length < LIVE_RULES.bumpScatter && beaver.carried.length > 0 && attempt < 8) {
      const fan = FAN_ORDER[(attempt + (tick & 1)) % FAN_ORDER.length]!;
      const [ox, oy] = CLOCKWISE_SCATTER[(baseSector + fan) % CLOCKWISE_SCATTER.length]!;
      attempt += 1;
      const spot = landing(game, reach, occupied, contact, { x: contact.x + ox, y: contact.y + oy });
      if (spot === null) break; // nowhere legal: the rest stay on the train
      const id = beaver.carried.pop()!;
      occupied[spot.tile] = 1;
      insertLog(game.state.worldLogs, { id, x: spot.x, y: spot.y, lockedUntil: tick + LIVE_RULES.scatterLockTicks });
      dropped.push({ id, x: spot.x, y: spot.y });
    }
    if (dropped.length > 0) {
      beaver.metrics.logsLost += dropped.length;
      events.push({ type: 'scatter', tick, slot: beaver.slot, logs: dropped });
    }
  }
};

const resolveBumps = (game: LiveGame, tick: number, events: LiveEvent[]): void => {
  const beavers = game.state.beavers;
  for (let i = 0; i < beavers.length; i += 1) {
    for (let j = i + 1; j < beavers.length; j += 1) {
      const a = beavers[i]!;
      const b = beavers[j]!;
      if (a.bumpCooldown !== 0 || b.bumpCooldown !== 0 || !boxesOverlap(a, b)) continue;
      if (inSafeZone(game, a) || inSafeZone(game, b)) continue;
      bump(game, a, b, tick, events);
    }
  }
  for (const beaver of beavers) if (beaver.bumpCooldown > 0) beaver.bumpCooldown -= 1;
};

// ---------------------------------------------------------------- the tick

/**
 * Advances every beaver one tick in place and returns the tick's events.
 * samples[slot] is read only on sample ticks: null (or missing) repeats the
 * slot's direction without a build; a non-null sample must be the valid
 * sample with index tick / 3, or this throws. A finished game returns [].
 */
export const stepLiveGame = (game: LiveGame, samples: readonly (InputSample | null)[]): LiveEvent[] => {
  const { state, players } = game;
  if (state.finished) return [];
  if (samples.length > players) throw new Error(`stepLiveGame: ${samples.length} samples for ${players} beavers`);
  const tick = state.tick;
  const beavers = state.beavers;
  const events: LiveEvent[] = [];

  let presses = 0; // bit per slot with a build press this tick
  if (tick % SAMPLE_TICKS === 0) {
    const index = tick / SAMPLE_TICKS;
    for (let slot = 0; slot < players; slot += 1) {
      const sample = samples[slot] ?? null;
      if (sample === null) continue;
      if (sample.sample !== index || !isDirection(sample.direction) || typeof sample.build !== 'boolean') {
        throw new Error(`stepLiveGame: slot ${slot} needs a valid input sample ${index} or null`);
      }
      const beaver = beavers[slot]!;
      beaver.direction = sample.direction | 0;
      if (beaver.direction !== LIVE_BASE_RULES.idleDirection) beaver.facing = beaver.direction;
      if (sample.build) presses |= 1 << slot;
    }
  }

  const shift = Math.floor(tick / SAMPLE_TICKS) % players;
  for (let i = 0; i < players; i += 1) {
    const beaver = beavers[(shift + i) % players]!;
    if (beaver.construction !== null) advanceConstruction(game, beaver, tick, events);
    else move(game, beaver);
  }
  resolveBumps(game, tick, events);
  for (let i = 0; i < players; i += 1) collect(game, beavers[(shift + i) % players]!, tick, events);
  if (presses !== 0) {
    for (let i = 0; i < players; i += 1) {
      const beaver = beavers[(shift + i) % players]!;
      if ((presses & (1 << beaver.slot)) !== 0 && beaver.construction === null) build(game, beaver, tick, events);
    }
  }
  for (let i = 0; i < players; i += 1) deposit(game, beavers[(shift + i) % players]!, tick, events);

  state.tick = tick + 1;
  if (state.tick >= LIVE_BASE_RULES.durationTicks) {
    state.finished = true;
    events.push({ type: 'finished', tick, scores: beavers.map((beaver) => beaver.score) });
  }
  return events;
};

// ---------------------------------------------------------------- replay, hash, clone

const framesProblem = (frames: unknown): string | null => {
  const samples = LIVE_BASE_RULES.inputSamples;
  if (!Array.isArray(frames)) return 'Live frames must be an array of slots';
  if (frames.length < 1 || frames.length > LIVE_RULES.maxPlayers) {
    return `A live match has 1-${LIVE_RULES.maxPlayers} slots, got ${frames.length}`;
  }
  for (let slot = 0; slot < frames.length; slot += 1) {
    const list: unknown = frames[slot];
    if (!Array.isArray(list)) return `Slot ${slot} frames must be an array`;
    if (list.length !== samples) return `Slot ${slot} needs exactly ${samples} entries, got ${list.length}`;
    for (let i = 0; i < samples; i += 1) {
      const frame: unknown = list[i];
      if (frame === null) continue;
      if (typeof frame !== 'object' || Array.isArray(frame)) return `Slot ${slot} sample ${i} must be an object or null`;
      const { sample, direction, build: pressed } = frame as Record<string, unknown>;
      if (sample !== i) return `Slot ${slot} sample ${i} is missing, duplicated or out of order`;
      if (!isDirection(direction)) return `Slot ${slot} sample ${i} direction must be an integer 0-256`;
      if (typeof pressed !== 'boolean') return `Slot ${slot} sample ${i} build flag must be a boolean`;
    }
  }
  return null;
};

export const summarizeLiveSlots = (state: LiveGameState): LiveSlotSummary[] =>
  state.beavers.map((beaver) => ({
    slot: beaver.slot,
    score: beaver.score,
    bestHaul: beaver.metrics.bestHaul,
    deposits: beaver.metrics.deposits,
    bridgesBuilt: beaver.metrics.bridgesBuilt,
    bumps: beaver.metrics.bumps,
    logsLost: beaver.metrics.logsLost,
    firstDepositTick: beaver.metrics.firstDepositTick,
  }));

/** SHA-256 hex of the canonical JSON of the live state. */
export const hashLiveState = (state: LiveGameState): string => canonicalHash(state);

/**
 * Validates the stored inputs itself (1..maxPlayers slots of exactly 600
 * entries, each null or a valid sample with its own index) and plays the
 * whole match. Never throws for bad frames or an unsupported map version.
 */
export const replayLiveMatch = (
  manifest: DailyManifest,
  frames: readonly (readonly (InputSample | null)[])[]
): LiveReplayResult => {
  if (manifest.rulesVersion !== LIVE_BASE_RULES.version) {
    return {
      ok: false,
      reason: 'VERSION_MISMATCH',
      message: `${RULES_LIVE} plays ${LIVE_BASE_RULES.version} maps, not ${String(manifest.rulesVersion)}`,
    };
  }
  const problem = framesProblem(frames);
  if (problem !== null) return { ok: false, reason: 'INPUT_INVALID', message: problem };
  const game = createLiveGame(manifest, frames.length);
  const samples: (InputSample | null)[] = new Array<InputSample | null>(frames.length).fill(null);
  for (let tick = 0; tick < LIVE_BASE_RULES.durationTicks; tick += 1) {
    if (tick % SAMPLE_TICKS === 0) {
      for (let slot = 0; slot < frames.length; slot += 1) samples[slot] = frames[slot]![tick / SAMPLE_TICKS]!;
    }
    stepLiveGame(game, samples);
  }
  return { ok: true, summaries: summarizeLiveSlots(game.state), finalStateHash: hashLiveState(game.state), state: game.state };
};

const cloneBeaver = (beaver: LiveBeaverState): LiveBeaverState => ({
  ...beaver,
  carried: beaver.carried.slice(),
  banked: beaver.banked.slice(),
  construction: beaver.construction === null ? null : { ...beaver.construction },
  metrics: { ...beaver.metrics },
});

/** Snapshot for client rollback: the dynamic state and blocked map are copied, while manifest and immutable worldLogs entries are shared. */
export const cloneLiveGame = (game: LiveGame): LiveGame => {
  const { state } = game;
  return {
    manifest: game.manifest,
    players: game.players,
    blocked: game.blocked.slice(),
    state: {
      ...state,
      beavers: state.beavers.map(cloneBeaver),
      worldLogs: state.worldLogs.slice(),
      spent: state.spent.slice(),
      bridges: { ...state.bridges },
      bridgeBuilders: { ...state.bridgeBuilders },
    },
  };
};

// ---------------------------------------------------------------- HUD

/**
 * The HUD's contextual bridge for one beaver, by the same rules as its
 * build press:
 *  - BUILDING: this beaver is building `bridgeId` (a press is ignored);
 *  - AVAILABLE: the nearest CLOSED bridge in reach, with `need` logs still
 *    missing (0 when `affordable`);
 *  - TAKEN: no CLOSED bridge in reach, but `builder` is building this one;
 *  - null: nothing in reach (a press says MOVE_CLOSER), or the match is over.
 * For a one-beaver match, AVAILABLE and null agree with solo `buildTarget`
 * (solo returns null while building). Like solo, it reads the current
 * state: a press resolves on the next sample tick after that tick's
 * movement, bumps and collection, and after presses earlier in P(t).
 */
export type LiveBuildTarget = {
  status: 'AVAILABLE' | 'BUILDING' | 'TAKEN';
  bridgeId: string;
  cost: number;
  need: number;
  affordable: boolean;
  /** Slot building it (this beaver for BUILDING, another for TAKEN); null when AVAILABLE. */
  builder: number | null;
  /** Construction ticks left when BUILDING or TAKEN; null when AVAILABLE. */
  ticksLeft: number | null;
};

export const liveBuildTarget = (game: LiveGame, slot: number): LiveBuildTarget | null => {
  const beaver = game.state.beavers[slot];
  if (beaver === undefined || game.state.finished) return null;
  const costOf = (id: string): number => game.manifest.bridges.find((bridge) => bridge.id === id)?.cost ?? 0;
  if (beaver.construction !== null) {
    const { bridgeId, ticksLeft } = beaver.construction;
    return { status: 'BUILDING', bridgeId, cost: costOf(bridgeId), need: 0, affordable: false, builder: slot, ticksLeft };
  }
  const open = nearestBridge(game, beaver, 'CLOSED');
  if (open !== null) {
    const need = Math.max(0, open.cost - beaver.carried.length);
    return { status: 'AVAILABLE', bridgeId: open.id, cost: open.cost, need, affordable: need === 0, builder: null, ticksLeft: null };
  }
  const taken = nearestBridge(game, beaver, 'BUILDING');
  if (taken === null) return null;
  const builder = game.state.bridgeBuilders[taken.id] ?? null;
  const ticksLeft = builder === null ? null : (game.state.beavers[builder]?.construction?.ticksLeft ?? null);
  return { status: 'TAKEN', bridgeId: taken.id, cost: taken.cost, need: 0, affordable: false, builder, ticksLeft };
};
