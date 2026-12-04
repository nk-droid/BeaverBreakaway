import { canonicalHash } from '../../shared/contracts/canonical.ts';
import type { BridgeState, InputSample } from '../../shared/contracts/engine.ts';
import {
  LIVE_RULES,
  RULES_LIVE,
  type LiveBeaverState,
  type LiveEngineApi,
  type LiveEvent,
  type LiveGame,
  type LiveGameState,
  type LiveLog,
  type LiveReplayResult,
  type LiveSlotSummary,
} from '../../shared/contracts/live.ts';
import type { BridgeSpec, DailyManifest } from '../../shared/contracts/manifest.ts';
import { isWalkableTile, rulesFor, type Rules } from '../../shared/contracts/rules.ts';
import { boxOverlapsBlocked, moveBox } from '../../shared/game/movement.ts';

/**
 * STAND-IN for the engine lane's `src/shared/game/live` (contract C7).
 * It follows the per-tick order documented in contracts/live.ts so the
 * client netcode, the live runtime and the preview harness can be built and
 * tested before the real engine lands. Nothing imports this directly except
 * `./engine.ts` (the client's single engine import point) and the harness,
 * so switching to the real engine is a one-line change there.
 *
 * Same determinism rules as bb-rules-1: integer world units, squared
 * distances, no clocks or randomness, ascending-ID orders.
 */

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const squared = (dx: number, dy: number): number => dx * dx + dy * dy;

const rulesOf = (manifest: DailyManifest): Rules => {
  const rules = rulesFor(manifest.rulesVersion);
  if (rules === null) throw new Error(`Unsupported rules version: ${String(manifest.rulesVersion)}`);
  return rules;
};

/** Tile offsets in a fixed spiral order (ring by ring, clockwise from east). */
const spiral = (rings: number): [number, number][] => {
  const out: [number, number][] = [[0, 0]];
  for (let r = 1; r <= rings; r += 1) {
    const ring: [number, number][] = [];
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dy = -r; dy <= r; dy += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) === r) ring.push([dx, dy]);
      }
    }
    ring.sort((a, b) => Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0]) || a[0] - b[0] || a[1] - b[1]);
    out.push(...ring);
  }
  return out;
};
const SPAWN_SPIRAL = spiral(6);

const spawnPoints = (manifest: DailyManifest, rules: Rules, blocked: Uint8Array, players: number): { x: number; y: number }[] => {
  const points: { x: number; y: number }[] = [];
  const minSq = rules.tileSize * rules.tileSize;
  for (const [dx, dy] of SPAWN_SPIRAL) {
    if (points.length >= players) break;
    const x = manifest.playerStart.positionX + dx * rules.tileSize;
    const y = manifest.playerStart.positionY + dy * rules.tileSize;
    if (boxOverlapsBlocked(rules, blocked, x, y)) continue;
    if (points.some((p) => squared(p.x - x, p.y - y) < minSq)) continue;
    points.push({ x, y });
  }
  while (points.length < players) points.push({ x: manifest.playerStart.positionX, y: manifest.playerStart.positionY });
  return points;
};

export const createLiveGame = (manifest: DailyManifest, players: number): LiveGame => {
  const rules = rulesOf(manifest);
  const n = Math.max(1, Math.min(LIVE_RULES.maxPlayers, Math.floor(players)));
  const cells = rules.worldTiles * rules.worldTiles;
  const blocked = new Uint8Array(cells);
  for (let i = 0; i < cells; i += 1) {
    const tile = manifest.world.tiles[i];
    blocked[i] = tile !== undefined && isWalkableTile(tile) ? 0 : 1;
  }
  const bridges: Record<string, BridgeState> = {};
  for (const id of manifest.bridges.map((bridge) => bridge.id).sort(compareIds)) bridges[id] = 'CLOSED';
  const beavers: LiveBeaverState[] = spawnPoints(manifest, rules, blocked, n).map((p, slot) => ({
    slot,
    playerX: p.x,
    playerY: p.y,
    direction: rules.idleDirection,
    facing: 64,
    carried: [],
    banked: [],
    score: 0,
    construction: null,
    bumpCooldown: 0,
    metrics: { pickups: 0, deposits: 0, bestHaul: 0, bridgesBuilt: 0, bumps: 0, logsLost: 0, firstDepositTick: null },
  }));
  const worldLogs: LiveLog[] = manifest.logs
    .map((log) => ({ id: log.id, x: log.positionX, y: log.positionY, lockedUntil: 0 }))
    .sort((a, b) => compareIds(a.id, b.id));
  const state: LiveGameState = {
    rulesVersion: RULES_LIVE,
    contentHash: manifest.contentHash,
    tick: 0,
    finished: false,
    beavers,
    worldLogs,
    spent: [],
    bridges,
    bridgeBuilders: {},
  };
  return { manifest, players: n, state, blocked };
};

/** Deep copy of the dynamic state; the manifest is shared. */
export const cloneLiveGame = (game: LiveGame): LiveGame => ({
  manifest: game.manifest,
  players: game.players,
  blocked: game.blocked.slice(),
  state: {
    ...game.state,
    beavers: game.state.beavers.map((b) => ({
      ...b,
      carried: b.carried.slice(),
      banked: b.banked.slice(),
      construction: b.construction === null ? null : { ...b.construction },
      metrics: { ...b.metrics },
    })),
    worldLogs: game.state.worldLogs.map((log) => ({ ...log })),
    spent: game.state.spent.slice(),
    bridges: { ...game.state.bridges },
    bridgeBuilders: { ...game.state.bridgeBuilders },
  },
});

const selectBridge = (game: LiveGame, rules: Rules, beaver: LiveBeaverState): BridgeSpec | null => {
  const reach = rules.bridgeActivation * rules.bridgeActivation;
  let best: BridgeSpec | null = null;
  let bestDistance = 0;
  for (const bridge of game.manifest.bridges) {
    if (game.state.bridges[bridge.id] !== 'CLOSED') continue;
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

/** Scatter candidates: 16 directions on rings 1.25, 1.75 and 2.5 tiles out (all beyond pickup range). */
const SCATTER_OFFSETS: [number, number][] = (() => {
  const out: [number, number][] = [];
  for (const radius of [1280, 1792, 2560]) {
    for (let i = 0; i < 16; i += 1) {
      const a = (i * Math.PI * 2) / 16;
      out.push([Math.round(Math.cos(a) * radius), Math.round(Math.sin(a) * radius)]);
    }
  }
  return out;
})();

const scatterSpots = (game: LiveGame, rules: Rules, x: number, y: number, count: number, salt: number, taken: { x: number; y: number }[]): { x: number; y: number }[] => {
  const lodge = game.manifest.lodge;
  const bank = lodge.bankRadius * lodge.bankRadius;
  const minSq = LIVE_RULES.scatterMinDistance * LIVE_RULES.scatterMinDistance;
  const out: { x: number; y: number }[] = [];
  const n = SCATTER_OFFSETS.length;
  for (let k = 0; k < n && out.length < count; k += 1) {
    const [dx, dy] = SCATTER_OFFSETS[(k * 5 + salt * 3) % n]!;
    const sx = x + dx;
    const sy = y + dy;
    const span = rules.worldTiles * rules.tileSize;
    if (sx < rules.playerRadius || sy < rules.playerRadius || sx > span - rules.playerRadius || sy > span - rules.playerRadius) continue;
    if (squared(sx - x, sy - y) < minSq) continue;
    if (boxOverlapsBlocked(rules, game.blocked, sx, sy)) continue;
    if (squared(sx - lodge.positionX, sy - lodge.positionY) <= bank) continue;
    if ([...taken, ...out].some((p) => squared(p.x - sx, p.y - sy) < 256 * 256)) continue;
    out.push({ x: sx, y: sy });
  }
  return out;
};

const isDirection = (value: unknown, rules: Rules): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= rules.idleDirection;

export const stepLiveGame = (game: LiveGame, samples: readonly (InputSample | null)[]): LiveEvent[] => {
  const { state, manifest } = game;
  if (state.finished) return [];
  const rules = rulesOf(manifest);
  const tick = state.tick;
  const n = state.beavers.length;
  const events: LiveEvent[] = [];

  // 1. Samples (null repeats the previous direction without a build).
  const pressed = new Array<boolean>(n).fill(false);
  if (tick % rules.ticksPerSample === 0) {
    const index = tick / rules.ticksPerSample;
    for (let slot = 0; slot < n; slot += 1) {
      const sample = samples[slot] ?? null;
      if (sample === null) continue;
      if (sample.sample !== index || !isDirection(sample.direction, rules) || typeof sample.build !== 'boolean') {
        throw new Error(`stepLiveGame: slot ${slot} needs a valid sample ${index}`);
      }
      const beaver = state.beavers[slot]!;
      beaver.direction = sample.direction | 0;
      if (beaver.direction !== rules.idleDirection) beaver.facing = beaver.direction;
      pressed[slot] = sample.build;
    }
  }

  // 2. Priority order rotates every sample.
  const shift = Math.floor(tick / rules.ticksPerSample) % n;
  const order = Array.from({ length: n }, (_, i) => (i + shift) % n);
  for (const slot of order) {
    const beaver = state.beavers[slot]!;
    if (beaver.construction !== null) {
      beaver.construction.ticksLeft -= 1;
      if (beaver.construction.ticksLeft <= 0) {
        const id = beaver.construction.bridgeId;
        state.bridges[id] = 'OPEN';
        for (const cell of manifest.bridges.find((b) => b.id === id)?.cells ?? []) game.blocked[cell] = 0;
        beaver.construction = null;
        beaver.metrics.bridgesBuilt += 1;
        events.push({ type: 'bridgeOpen', tick, slot, bridgeId: id });
      }
    } else if (beaver.direction !== rules.idleDirection) {
      const vector = rules.directions[beaver.direction];
      if (vector) {
        const next = moveBox(rules, game.blocked, beaver.playerX, beaver.playerY, vector[0], vector[1]);
        beaver.playerX = next.x;
        beaver.playerY = next.y;
      }
    }
  }

  // 3. Bumps.
  const lodge = manifest.lodge;
  const safe = LIVE_RULES.lodgeSafeRadius * LIVE_RULES.lodgeSafeRadius;
  const reach = rules.playerRadius * 2;
  const nearLodge = (b: LiveBeaverState): boolean => squared(b.playerX - lodge.positionX, b.playerY - lodge.positionY) <= safe;
  const placed: { x: number; y: number }[] = [];
  for (let a = 0; a < n; a += 1) {
    for (let b = a + 1; b < n; b += 1) {
      const A = state.beavers[a]!;
      const B = state.beavers[b]!;
      if (A.bumpCooldown > 0 || B.bumpCooldown > 0) continue;
      if (Math.abs(A.playerX - B.playerX) >= reach || Math.abs(A.playerY - B.playerY) >= reach) continue;
      if (nearLodge(A) || nearLodge(B)) continue;
      const x = Math.floor((A.playerX + B.playerX) / 2);
      const y = Math.floor((A.playerY + B.playerY) / 2);
      events.push({ type: 'bump', tick, slots: [a, b], x, y });
      for (const beaver of [A, B]) {
        beaver.metrics.bumps += 1;
        beaver.bumpCooldown = LIVE_RULES.bumpCooldownTicks;
        const count = Math.min(LIVE_RULES.bumpScatter, beaver.carried.length);
        if (count === 0) continue;
        const spots = scatterSpots(game, rules, x, y, count, tick + beaver.slot, placed);
        const dropped = beaver.carried.splice(beaver.carried.length - spots.length, spots.length);
        const logs = dropped.map((id, i) => ({ id, x: spots[i]!.x, y: spots[i]!.y }));
        placed.push(...logs);
        for (const log of logs) state.worldLogs.push({ ...log, lockedUntil: tick + LIVE_RULES.scatterLockTicks });
        state.worldLogs.sort((p, q) => compareIds(p.id, q.id));
        beaver.metrics.logsLost += logs.length;
        if (logs.length > 0) events.push({ type: 'scatter', tick, slot: beaver.slot, logs });
      }
    }
  }
  for (const beaver of state.beavers) if (beaver.bumpCooldown > 0) beaver.bumpCooldown -= 1;

  // 4. Collect.
  const pickup = rules.pickupRadius * rules.pickupRadius;
  for (const slot of order) {
    const beaver = state.beavers[slot]!;
    let i = 0;
    while (i < state.worldLogs.length && beaver.carried.length < rules.carryLimit) {
      const log = state.worldLogs[i]!;
      if (log.lockedUntil > tick || squared(log.x - beaver.playerX, log.y - beaver.playerY) > pickup) {
        i += 1;
        continue;
      }
      state.worldLogs.splice(i, 1);
      beaver.carried.push(log.id);
      beaver.metrics.pickups += 1;
      events.push({ type: 'pickup', tick, slot, logId: log.id, carried: beaver.carried.length });
      if (beaver.carried.length === rules.carryLimit) events.push({ type: 'capacityReached', tick, slot });
    }
  }

  // 5. Builds on shared bridges.
  for (const slot of order) {
    const beaver = state.beavers[slot]!;
    if (!pressed[slot] || beaver.construction !== null) continue;
    const bridge = selectBridge(game, rules, beaver);
    if (bridge === null) {
      events.push({ type: 'buildFail', tick, slot, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 });
      continue;
    }
    const carried = beaver.carried.length;
    if (carried < bridge.cost) {
      events.push({ type: 'buildFail', tick, slot, reason: 'NEED_LOGS', bridgeId: bridge.id, need: bridge.cost - carried });
      continue;
    }
    state.spent.push(...beaver.carried.splice(carried - bridge.cost, bridge.cost));
    state.bridges[bridge.id] = 'BUILDING';
    state.bridgeBuilders[bridge.id] = slot;
    beaver.construction = { bridgeId: bridge.id, ticksLeft: rules.buildTicks };
    events.push({ type: 'buildStart', tick, slot, bridgeId: bridge.id, cost: bridge.cost });
  }

  // 6. Deposits.
  const bank = lodge.bankRadius * lodge.bankRadius;
  for (const beaver of state.beavers) {
    const count = beaver.carried.length;
    if (count === 0 || squared(lodge.positionX - beaver.playerX, lodge.positionY - beaver.playerY) > bank) continue;
    beaver.banked.push(...beaver.carried.splice(0, count));
    beaver.score += count;
    beaver.metrics.deposits += 1;
    if (count > beaver.metrics.bestHaul) beaver.metrics.bestHaul = count;
    if (beaver.metrics.firstDepositTick === null) beaver.metrics.firstDepositTick = tick;
    events.push({ type: 'deposit', tick, slot: beaver.slot, count, score: beaver.score });
  }

  // 7.
  state.tick = tick + 1;
  if (state.tick >= rules.durationTicks) {
    state.finished = true;
    events.push({ type: 'finished', tick, scores: state.beavers.map((b) => b.score) });
  }
  return events;
};

export const hashLiveState = (state: LiveGameState): string => canonicalHash(state);

export const summarizeLive = (state: LiveGameState): LiveSlotSummary[] =>
  state.beavers.map((b) => ({
    slot: b.slot,
    score: b.score,
    bestHaul: b.metrics.bestHaul,
    deposits: b.metrics.deposits,
    bridgesBuilt: b.metrics.bridgesBuilt,
    bumps: b.metrics.bumps,
    logsLost: b.metrics.logsLost,
    firstDepositTick: b.metrics.firstDepositTick,
  }));

export const replayLiveMatch = (manifest: DailyManifest, frames: readonly (readonly (InputSample | null)[])[]): LiveReplayResult => {
  const rules = rulesFor(manifest.rulesVersion);
  if (rules === null) return { ok: false, reason: 'VERSION_MISMATCH', message: `Unsupported rules version: ${String(manifest.rulesVersion)}` };
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > LIVE_RULES.maxPlayers) {
    return { ok: false, reason: 'INPUT_INVALID', message: 'Between 1 and 8 slots are required' };
  }
  for (const [slot, list] of frames.entries()) {
    if (!Array.isArray(list) || list.length !== rules.inputSamples) {
      return { ok: false, reason: 'INPUT_INVALID', message: `Slot ${slot} needs exactly ${rules.inputSamples} entries` };
    }
    for (const [i, frame] of list.entries()) {
      if (frame === null) continue;
      if (frame.sample !== i || !isDirection(frame.direction, rules) || typeof frame.build !== 'boolean') {
        return { ok: false, reason: 'INPUT_INVALID', message: `Slot ${slot} sample ${i} is invalid` };
      }
    }
  }
  const game = createLiveGame(manifest, frames.length);
  const per = rules.ticksPerSample;
  for (let tick = 0; tick < rules.durationTicks; tick += 1) {
    stepLiveGame(game, tick % per === 0 ? frames.map((list) => list[tick / per] ?? null) : []);
  }
  return { ok: true, summaries: summarizeLive(game.state), finalStateHash: hashLiveState(game.state), state: game.state };
};

export const stubEngine: LiveEngineApi & { cloneLiveGame: typeof cloneLiveGame } = {
  createLiveGame,
  stepLiveGame,
  replayLiveMatch,
  hashLiveState,
  cloneLiveGame,
};
