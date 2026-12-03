import type { BridgeState, Game, GameState } from '../contracts/engine.ts';
import { isWalkableTile } from '../contracts/rules.ts';
import { boxOverlapsBlocked } from './movement.ts';

/**
 * GAMEPLAY.md "Required invariants", checked against one game state, plus
 * the history-dependent ones (score never decreases, bridges never revert,
 * nothing respawns) when the state before the last step is supplied.
 * Returns one message per violation; an empty array means every invariant
 * holds. Pure and side-effect free; meant for tests and debug builds.
 */

const RANK: Readonly<Record<BridgeState, number>> = { CLOSED: 0, BUILDING: 1, OPEN: 2 };

const startsWith = (list: readonly string[], prefix: readonly string[]): boolean =>
  prefix.length <= list.length && prefix.every((id, i) => list[i] === id);

const isIndex = (value: number, max: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= max;

export const checkInvariants = (game: Game, previous?: GameState): string[] => {
  const problems: string[] = [];
  const fail = (message: string): void => {
    problems.push(message);
  };
  const { state, context } = game;
  const { manifest, rules } = context;

  // Conservation: every log ID in exactly one of world/carried/banked/spent.
  const where = new Map<string, string>();
  const places: [string, readonly string[]][] = [
    ['world', state.worldLogs],
    ['carried', state.carried],
    ['banked', state.banked],
    ['spent', state.spent],
  ];
  for (const [place, ids] of places) {
    for (const id of ids) {
      if (!context.logPositions.has(id)) fail(`${place} holds unknown log ${id}`);
      const seen = where.get(id);
      if (seen === undefined) where.set(id, place);
      else fail(`log ${id} is in both ${seen} and ${place}`);
    }
  }
  for (const log of manifest.logs) {
    if (!where.has(log.id)) fail(`log ${log.id} is in no collection`);
  }
  const total = state.worldLogs.length + state.carried.length + state.banked.length + state.spent.length;
  if (total !== manifest.logs.length) {
    fail(`log total ${total} differs from the manifest's ${manifest.logs.length}`);
  }
  for (let i = 1; i < state.worldLogs.length; i += 1) {
    if (state.worldLogs[i - 1]! >= state.worldLogs[i]!) {
      fail('world logs are not in ascending ID order');
      break;
    }
  }

  // Score and inventory bounds.
  if (state.score !== state.banked.length) {
    fail(`score ${state.score} differs from banked count ${state.banked.length}`);
  }
  if (state.carried.length > rules.carryLimit) {
    fail(`carried ${state.carried.length} exceeds capacity ${rules.carryLimit}`);
  }

  // Bridges: known IDs, each charged exactly once when it left CLOSED.
  const ids = manifest.bridges.map((bridge) => bridge.id);
  const keys = Object.keys(state.bridges);
  if (keys.length !== ids.length || !ids.every((id) => keys.includes(id))) {
    fail(`bridge states [${keys.join(',')}] differ from the manifest's [${ids.join(',')}]`);
  }
  let charged = 0;
  let open = 0;
  const building: string[] = [];
  for (const bridge of manifest.bridges) {
    const status = state.bridges[bridge.id];
    if (status === undefined || !(status in RANK)) {
      fail(`bridge ${bridge.id} has invalid state ${String(status)}`);
      continue;
    }
    if (status !== 'CLOSED') charged += bridge.cost;
    if (status === 'OPEN') open += 1;
    if (status === 'BUILDING') building.push(bridge.id);
  }
  if (state.spent.length !== charged) {
    fail(`spent ${state.spent.length} logs but built bridges cost ${charged}`);
  }
  const construction = state.construction;
  if (construction === null) {
    if (building.length > 0) fail(`bridge ${building.join(',')} is BUILDING without construction`);
  } else {
    if (building.length !== 1 || building[0] !== construction.bridgeId) {
      fail(`construction of ${construction.bridgeId} disagrees with BUILDING bridges [${building.join(',')}]`);
    }
    if (!Number.isInteger(construction.ticksLeft) || construction.ticksLeft < 1 || construction.ticksLeft > rules.buildTicks) {
      fail(`construction ticksLeft ${construction.ticksLeft} is outside 1..${rules.buildTicks}`);
    }
  }

  // Metrics agree with the collections they summarize.
  const metrics = state.metrics;
  const pickedUp = manifest.logs.length - state.worldLogs.length;
  if (metrics.pickups !== pickedUp) fail(`pickups ${metrics.pickups} but ${pickedUp} logs left the map`);
  if (metrics.bridgesBuilt !== open) fail(`bridgesBuilt ${metrics.bridgesBuilt} but ${open} bridges are OPEN`);
  if (metrics.buildsStarted !== open + building.length) {
    fail(`buildsStarted ${metrics.buildsStarted} but ${open + building.length} bridges left CLOSED`);
  }
  if ((metrics.deposits === 0) !== (state.score === 0)) {
    fail(`deposits ${metrics.deposits} disagree with score ${state.score}`);
  }
  if ((metrics.deposits === 0) !== (metrics.firstDepositTick === null)) {
    fail(`deposits ${metrics.deposits} disagree with firstDepositTick ${String(metrics.firstDepositTick)}`);
  }
  if (metrics.bestHaul > rules.carryLimit || metrics.bestHaul > state.score) {
    fail(`bestHaul ${metrics.bestHaul} is impossible for score ${state.score}`);
  }
  if (metrics.deposits > 0 && metrics.bestHaul * metrics.deposits < state.score) {
    fail(`bestHaul ${metrics.bestHaul} over ${metrics.deposits} deposits cannot bank ${state.score}`);
  }

  // Clock.
  if (!isIndex(state.tick, rules.durationTicks)) fail(`tick ${state.tick} is outside 0..${rules.durationTicks}`);
  if (state.finished !== (state.tick === rules.durationTicks)) {
    fail(`finished is ${state.finished} at tick ${state.tick}`);
  }
  if (!isIndex(state.direction, rules.idleDirection)) fail(`direction ${state.direction} is invalid`);
  if (!isIndex(state.facing, rules.directionCount - 1)) fail(`facing ${state.facing} is invalid`);

  // Terrain: the live blocked map matches the bridges, and the box is legal.
  const side = rules.worldTiles;
  const expected = new Uint8Array(side * side);
  for (let i = 0; i < expected.length; i += 1) {
    const tile = manifest.world.tiles[i];
    expected[i] = tile !== undefined && isWalkableTile(tile) ? 0 : 1;
  }
  for (const bridge of manifest.bridges) {
    if (state.bridges[bridge.id] === 'OPEN') for (const cell of bridge.cells) expected[cell] = 0;
  }
  if (context.blocked.length !== expected.length || expected.some((v, i) => context.blocked[i] !== v)) {
    fail('blocked tiles disagree with the terrain and OPEN bridges');
  }
  const r = rules.playerRadius;
  const span = side * rules.tileSize;
  if (
    !Number.isInteger(state.playerX) ||
    !Number.isInteger(state.playerY) ||
    state.playerX < r ||
    state.playerY < r ||
    state.playerX > span - r ||
    state.playerY > span - r
  ) {
    fail(`player (${state.playerX}, ${state.playerY}) is not inside the world`);
  } else if (boxOverlapsBlocked(rules, expected, state.playerX, state.playerY)) {
    fail(`player (${state.playerX}, ${state.playerY}) overlaps blocked terrain`);
  }

  if (previous !== undefined) {
    if (state.tick < previous.tick) fail(`tick went back from ${previous.tick} to ${state.tick}`);
    if (previous.finished && !state.finished) fail('a finished game resumed');
    if (state.score < previous.score) fail(`score decreased from ${previous.score} to ${state.score}`);
    if (!startsWith(state.banked, previous.banked)) fail('banked logs were removed or reordered');
    if (!startsWith(state.spent, previous.spent)) fail('spent logs were removed or reordered');
    const before = new Set(previous.worldLogs);
    for (const id of state.worldLogs) {
      if (!before.has(id)) fail(`log ${id} respawned on the map`);
    }
    for (const id of ids) {
      const now = state.bridges[id];
      const was = previous.bridges[id];
      if (now !== undefined && was !== undefined && RANK[now] < RANK[was]) {
        fail(`bridge ${id} went back from ${was} to ${now}`);
      }
    }
    const was = previous.metrics;
    for (const key of ['pickups', 'deposits', 'bestHaul', 'bridgesBuilt', 'buildsStarted'] as const) {
      if (metrics[key] < was[key]) fail(`metric ${key} decreased from ${was[key]} to ${metrics[key]}`);
    }
    if (was.firstDepositTick !== null && metrics.firstDepositTick !== was.firstDepositTick) {
      fail('firstDepositTick changed after the first deposit');
    }
  }
  return problems;
};
