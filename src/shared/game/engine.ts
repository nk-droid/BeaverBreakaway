import { canonicalHash } from '../contracts/canonical.ts';
import type {
  BridgeState,
  Game,
  GameEvent,
  GameState,
  InputSample,
  ReplayResult,
  RunSummary,
} from '../contracts/engine.ts';
import type { BridgeSpec, DailyManifest } from '../contracts/manifest.ts';
import { isWalkableTile, rulesFor, type Rules } from '../contracts/rules.ts';
import { moveBox } from './movement.ts';

/**
 * The bb-rules-1 deterministic engine. The per-tick order, event shapes and
 * state layout are fixed by src/shared/contracts/engine.ts and D-004..D-008;
 * every comment below that says "step n" refers to that order.
 *
 * Determinism rules kept throughout: integer world units only, squared
 * distances, no clocks or randomness, and every "stable order" is ascending
 * ID by UTF-16 code unit (the same order canonical JSON sorts keys in).
 */

/** The HUD's contextual bridge: what a build press here would target. */
export type BuildTarget = { bridgeId: string; cost: number; affordable: boolean };

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const squared = (dx: number, dy: number): number => dx * dx + dy * dy;

const isDirection = (value: unknown, rules: Rules): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= rules.idleDirection;

const requireRules = (version: string): Rules => {
  const rules = rulesFor(version);
  if (rules === null) throw new Error(`Unsupported rules version: ${String(version)}`);
  return rules;
};

/** Fresh game at tick 0. Throws on an unsupported rules version. */
export const createGame = (manifest: DailyManifest): Game => {
  const rules = requireRules(manifest.rulesVersion);
  const cells = rules.worldTiles * rules.worldTiles;
  const blocked = new Uint8Array(cells);
  for (let i = 0; i < cells; i += 1) {
    const tile = manifest.world.tiles[i];
    blocked[i] = tile !== undefined && isWalkableTile(tile) ? 0 : 1;
  }
  const logPositions = new Map<string, { x: number; y: number }>();
  for (const log of manifest.logs) logPositions.set(log.id, { x: log.positionX, y: log.positionY });
  const bridges: Record<string, BridgeState> = {};
  for (const id of manifest.bridges.map((bridge) => bridge.id).sort(compareIds)) {
    bridges[id] = 'CLOSED';
  }
  const state: GameState = {
    rulesVersion: rules.version,
    contentHash: manifest.contentHash,
    tick: 0,
    finished: false,
    playerX: manifest.playerStart.positionX,
    playerY: manifest.playerStart.positionY,
    direction: rules.idleDirection,
    facing: 64,
    worldLogs: manifest.logs.map((log) => log.id).sort(compareIds),
    carried: [],
    banked: [],
    spent: [],
    bridges,
    construction: null,
    score: 0,
    metrics: {
      pickups: 0,
      deposits: 0,
      bestHaul: 0,
      bridgesBuilt: 0,
      buildsStarted: 0,
      firstDepositTick: null,
    },
  };
  return { context: { manifest, rules, blocked, logPositions }, state };
};

/**
 * The bridge a build press at the current position would target: among
 * CLOSED bridges with an anchor at squared distance <= activation^2, the
 * nearest anchor wins, then the lower bridge ID.
 */
const selectBridge = (game: Game): BridgeSpec | null => {
  const { state, context } = game;
  const reach = context.rules.bridgeActivation * context.rules.bridgeActivation;
  let best: BridgeSpec | null = null;
  let bestDistance = 0;
  for (const bridge of context.manifest.bridges) {
    if (state.bridges[bridge.id] !== 'CLOSED') continue;
    for (const anchor of bridge.anchors) {
      const distance = squared(anchor.positionX - state.playerX, anchor.positionY - state.playerY);
      if (distance > reach) continue;
      if (
        best === null ||
        distance < bestDistance ||
        (distance === bestDistance && compareIds(bridge.id, best.id) < 0)
      ) {
        best = bridge;
        bestDistance = distance;
      }
    }
  }
  return best;
};

const bridgeSpec = (game: Game, id: string): BridgeSpec | undefined =>
  game.context.manifest.bridges.find((bridge) => bridge.id === id);

/** Step 2: count construction down; open the bridge when it reaches zero. */
const advanceConstruction = (game: Game, tick: number, events: GameEvent[]): void => {
  const { state, context } = game;
  const construction = state.construction;
  if (construction === null) return;
  construction.ticksLeft -= 1;
  if (construction.ticksLeft > 0) return;
  state.bridges[construction.bridgeId] = 'OPEN';
  for (const cell of bridgeSpec(game, construction.bridgeId)?.cells ?? []) context.blocked[cell] = 0;
  state.construction = null;
  state.metrics.bridgesBuilt += 1;
  events.push({ type: 'bridgeOpen', tick, bridgeId: construction.bridgeId });
};

/** Step 3: move by the held direction, resolve X then Y, clamp. */
const move = (game: Game): void => {
  const { state, context } = game;
  const { rules } = context;
  if (state.direction === rules.idleDirection) return;
  const vector = rules.directions[state.direction];
  if (vector === undefined) return;
  const next = moveBox(rules, context.blocked, state.playerX, state.playerY, vector[0], vector[1]);
  state.playerX = next.x;
  state.playerY = next.y;
};

/** Step 4: pick up qualifying world logs in ascending ID order until full. */
const collect = (game: Game, tick: number, events: GameEvent[]): void => {
  const { state, context } = game;
  const limit = context.rules.carryLimit;
  const world = state.worldLogs;
  if (state.carried.length >= limit || world.length === 0) return;
  const reach = context.rules.pickupRadius * context.rules.pickupRadius;
  let i = 0;
  while (i < world.length && state.carried.length < limit) {
    const id = world[i]!;
    const at = context.logPositions.get(id);
    if (at === undefined || squared(at.x - state.playerX, at.y - state.playerY) > reach) {
      i += 1;
      continue;
    }
    world.splice(i, 1);
    state.carried.push(id);
    state.metrics.pickups += 1;
    events.push({ type: 'pickup', tick, logId: id, carried: state.carried.length });
    if (state.carried.length === limit) events.push({ type: 'capacityReached', tick });
  }
};

/** Step 5: a build press. Spends from the end of the train, or fails cleanly. */
const build = (game: Game, tick: number, events: GameEvent[]): void => {
  const { state, context } = game;
  const bridge = selectBridge(game);
  if (bridge === null) {
    events.push({ type: 'buildFail', tick, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 });
    return;
  }
  const carried = state.carried.length;
  if (carried < bridge.cost) {
    events.push({
      type: 'buildFail',
      tick,
      reason: 'NEED_LOGS',
      bridgeId: bridge.id,
      need: bridge.cost - carried,
    });
    return;
  }
  state.spent.push(...state.carried.splice(carried - bridge.cost, bridge.cost));
  state.bridges[bridge.id] = 'BUILDING';
  state.construction = { bridgeId: bridge.id, ticksLeft: context.rules.buildTicks };
  state.metrics.buildsStarted += 1;
  events.push({ type: 'buildStart', tick, bridgeId: bridge.id, cost: bridge.cost });
};

/** Step 6: bank the whole train once on a nonempty visit to the lodge zone. */
const deposit = (game: Game, tick: number, events: GameEvent[]): void => {
  const { state, context } = game;
  const count = state.carried.length;
  if (count === 0) return;
  const lodge = context.manifest.lodge;
  const reach = lodge.bankRadius * lodge.bankRadius;
  if (squared(lodge.positionX - state.playerX, lodge.positionY - state.playerY) > reach) return;
  state.banked.push(...state.carried.splice(0, count));
  state.score += count;
  const metrics = state.metrics;
  metrics.deposits += 1;
  if (count > metrics.bestHaul) metrics.bestHaul = count;
  if (metrics.firstDepositTick === null) metrics.firstDepositTick = tick;
  events.push({ type: 'deposit', tick, count, score: state.score });
};

/**
 * Advances exactly one tick in place and returns that tick's events, each
 * stamped with the index of the tick that produced it (0..durationTicks-1).
 * On a tick divisible by ticksPerSample, `sample` must be the valid sample
 * with index tick / ticksPerSample, or this throws; on other ticks it is
 * ignored. A finished game is left untouched and returns [].
 */
export const stepGame = (game: Game, sample: InputSample | null): GameEvent[] => {
  const { state, context } = game;
  if (state.finished) return [];
  const { rules } = context;
  const tick = state.tick;
  const events: GameEvent[] = [];

  // Step 1: read the sample; its build flag is a one-shot for this tick.
  let buildPressed = false;
  if (tick % rules.ticksPerSample === 0) {
    const index = tick / rules.ticksPerSample;
    if (sample === null || sample.sample !== index) {
      throw new Error(`stepGame: tick ${tick} needs input sample ${index}`);
    }
    if (!isDirection(sample.direction, rules) || typeof sample.build !== 'boolean') {
      throw new Error(`stepGame: input sample ${index} is invalid`);
    }
    const direction = sample.direction | 0; // validated 0..256; folds -0 into 0
    state.direction = direction;
    if (direction !== rules.idleDirection) state.facing = direction;
    buildPressed = sample.build;
  }

  // Steps 2-3: construction locks movement (including its completing tick).
  if (state.construction !== null) advanceConstruction(game, tick, events);
  else move(game);

  collect(game, tick, events); // step 4
  // Step 5 sees construction as step 2 left it: a press on the tick a bridge
  // completes is a new request; presses earlier in the lock are ignored.
  if (buildPressed && state.construction === null) build(game, tick, events);
  deposit(game, tick, events); // step 6

  // Step 7.
  state.tick = tick + 1;
  if (state.tick >= rules.durationTicks) {
    state.finished = true;
    events.push({ type: 'finished', tick, score: state.score });
  }
  return events;
};

/** Checks an untrusted transcript; returns a message, or null if valid. */
const framesProblem = (frames: unknown, rules: Rules): string | null => {
  if (!Array.isArray(frames)) return 'Input frames must be an array';
  if (frames.length !== rules.inputSamples) {
    return `Exactly ${rules.inputSamples} input samples are required, got ${frames.length}`;
  }
  for (let i = 0; i < frames.length; i += 1) {
    const frame: unknown = frames[i];
    if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
      return `Input sample ${i} is missing or not an object`;
    }
    const { sample, direction, build: pressed } = frame as Record<string, unknown>;
    if (sample !== i) return `Input sample ${i} is missing, duplicated or out of order`;
    if (!isDirection(direction, rules)) {
      return `Input sample ${i} direction must be an integer 0-${rules.idleDirection}`;
    }
    if (typeof pressed !== 'boolean') return `Input sample ${i} build flag must be a boolean`;
  }
  return null;
};

/**
 * Validates the transcript itself (exactly inputSamples samples numbered
 * 0.. in order, integer directions 0..idle, boolean build flags) and runs
 * every tick. Never throws for bad frames or an unsupported rules version.
 */
export const replayRun = (manifest: DailyManifest, frames: readonly InputSample[]): ReplayResult => {
  const rules = rulesFor(manifest.rulesVersion);
  if (rules === null) {
    return {
      ok: false,
      reason: 'VERSION_MISMATCH',
      message: `Unsupported rules version: ${String(manifest.rulesVersion)}`,
    };
  }
  const problem = framesProblem(frames, rules);
  if (problem !== null) return { ok: false, reason: 'INPUT_INVALID', message: problem };
  const game = createGame(manifest);
  const per = rules.ticksPerSample;
  for (let tick = 0; tick < rules.durationTicks; tick += 1) {
    stepGame(game, tick % per === 0 ? frames[tick / per]! : null);
  }
  return { ok: true, summary: summarizeRun(game), state: game.state };
};

/** SHA-256 hex of the canonical JSON of the GameState. */
export const hashGameState = (state: GameState): string => canonicalHash(state);

export const summarizeRun = (game: Game): RunSummary => {
  const { state } = game;
  return {
    rulesVersion: state.rulesVersion,
    contentHash: state.contentHash,
    ticks: state.tick,
    score: state.score,
    bestHaul: state.metrics.bestHaul,
    bridgesBuilt: state.metrics.bridgesBuilt,
    spentLogs: state.spent.length,
    deposits: state.metrics.deposits,
    pickups: state.metrics.pickups,
    firstDepositTick: state.metrics.firstDepositTick,
    finalStateHash: hashGameState(state),
  };
};

/** Deep copy of the dynamic state; the immutable context is shared. */
export const cloneGame = (game: Game): Game => {
  const { state } = game;
  return {
    context: { ...game.context, blocked: game.context.blocked.slice() },
    state: {
      ...state,
      worldLogs: state.worldLogs.slice(),
      carried: state.carried.slice(),
      banked: state.banked.slice(),
      spent: state.spent.slice(),
      bridges: { ...state.bridges },
      construction: state.construction === null ? null : { ...state.construction },
      metrics: { ...state.metrics },
    },
  };
};

/**
 * The bridge a build press would target right now, for the HUD's cost and
 * placement preview. Same selection rule as step 5; null when there is no
 * eligible bridge or a press would be ignored (constructing or finished).
 * It reads the current state: a press is resolved on the next sample tick
 * after that tick's movement and collection (steps 3-4), so `affordable`
 * can change if logs still in reach join the train on that tick first.
 */
export const buildTarget = (game: Game): BuildTarget | null => {
  if (game.state.finished || game.state.construction !== null) return null;
  const bridge = selectBridge(game);
  if (bridge === null) return null;
  return { bridgeId: bridge.id, cost: bridge.cost, affordable: game.state.carried.length >= bridge.cost };
};
