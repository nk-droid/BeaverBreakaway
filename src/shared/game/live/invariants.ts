import type { BridgeState } from '../../contracts/engine.ts';
import { LIVE_RULES, type LiveGame, type LiveGameState } from '../../contracts/live.ts';
import { isWalkableTile } from '../../contracts/rules.ts';
import { boxOverlapsBlocked } from '../movement.ts';
import { LIVE_BASE_RULES } from './engine.ts';
import { tileAt } from './terrain.ts';

/**
 * Live invariants after any tick: every log in exactly one place (the
 * ground, one beaver's train or bank, or spent); each score equals its
 * banked count; trains within capacity; each bridge charged once, by its
 * recorded builder; no beaver inside blocked terrain; scattered logs on
 * walkable tile centres outside the lodge's safe radius. With the state
 * before the last step it also checks history: scores and banks only grow,
 * nothing spent comes back, bridges never revert. Returns one message per
 * violation; empty means every invariant holds.
 */

const RANK: Readonly<Record<BridgeState, number>> = { CLOSED: 0, BUILDING: 1, OPEN: 2 };

const startsWith = (list: readonly string[], prefix: readonly string[]): boolean =>
  prefix.length <= list.length && prefix.every((id, i) => list[i] === id);

const isIndex = (value: number, max: number): boolean => Number.isInteger(value) && value >= 0 && value <= max;

export const checkLiveInvariants = (game: LiveGame, previous?: LiveGameState): string[] => {
  const problems: string[] = [];
  const fail = (message: string): void => {
    problems.push(message);
  };
  const { state, manifest } = game;
  const rules = LIVE_BASE_RULES;
  const size = rules.tileSize;
  const side = rules.worldTiles;

  if (state.beavers.length !== game.players) fail(`${state.beavers.length} beavers for ${game.players} players`);
  state.beavers.forEach((beaver, i) => {
    if (beaver.slot !== i) fail(`beaver ${i} has slot ${beaver.slot}`);
  });

  // Conservation.
  const known = new Set(manifest.logs.map((log) => log.id));
  const where = new Map<string, string>();
  const place = (id: string, label: string): void => {
    if (!known.has(id)) fail(`${label} holds unknown log ${id}`);
    const seen = where.get(id);
    if (seen === undefined) where.set(id, label);
    else fail(`log ${id} is in both ${seen} and ${label}`);
  };
  for (const log of state.worldLogs) place(log.id, 'the ground');
  for (const beaver of state.beavers) {
    for (const id of beaver.carried) place(id, `slot ${beaver.slot}'s train`);
    for (const id of beaver.banked) place(id, `slot ${beaver.slot}'s bank`);
  }
  for (const id of state.spent) place(id, 'spent');
  for (const id of known) if (!where.has(id)) fail(`log ${id} is nowhere`);
  if (where.size !== known.size) fail(`${where.size} logs placed for ${known.size} in the manifest`);
  for (let i = 1; i < state.worldLogs.length; i += 1) {
    if (state.worldLogs[i - 1]!.id >= state.worldLogs[i]!.id) {
      fail('ground logs are not in ascending ID order');
      break;
    }
  }

  // Ground logs: untouched ones where the manifest put them; scattered ones on legal centres.
  const original = new Map(manifest.logs.map((log) => [log.id, log]));
  const lodge = manifest.lodge;
  const safe = LIVE_RULES.lodgeSafeRadius * LIVE_RULES.lodgeSafeRadius;
  const centres = new Set<number>();
  for (const log of state.worldLogs) {
    if (!Number.isInteger(log.lockedUntil) || log.lockedUntil < 0 || log.lockedUntil > state.tick + LIVE_RULES.scatterLockTicks) {
      fail(`log ${log.id} has lockedUntil ${log.lockedUntil} at tick ${state.tick}`);
    }
    if (log.lockedUntil === 0) {
      const from = original.get(log.id);
      if (from !== undefined && (from.positionX !== log.x || from.positionY !== log.y)) {
        fail(`log ${log.id} moved without being scattered`);
      }
      continue;
    }
    const tile = tileAt(rules, log.x, log.y);
    const col = tile % side;
    const centred = tile >= 0 && log.x === col * size + size / 2 && log.y === ((tile - col) / side) * size + size / 2;
    if (!centred) fail(`scattered log ${log.id} is not on a tile centre`);
    else if (game.blocked[tile] === 1) fail(`scattered log ${log.id} lies on blocked terrain`);
    else if (centres.has(tile)) fail(`scattered log ${log.id} shares its tile centre`);
    else centres.add(tile);
    const toLodge = (log.x - lodge.positionX) ** 2 + (log.y - lodge.positionY) ** 2;
    if (toLodge <= lodge.bankRadius * lodge.bankRadius) fail(`scattered log ${log.id} lies in the bank zone`);
    else if (toLodge <= safe) fail(`scattered log ${log.id} lies inside the lodge's safe radius`);
  }

  // Bridges: charged once each, by the recorded builder.
  let charged = 0;
  for (const bridge of manifest.bridges) {
    const status = state.bridges[bridge.id];
    const builder = state.bridgeBuilders[bridge.id];
    if (status === undefined || !(status in RANK)) {
      fail(`bridge ${bridge.id} has invalid state ${String(status)}`);
      continue;
    }
    if (status === 'CLOSED') {
      if (builder !== undefined) fail(`closed bridge ${bridge.id} has builder ${builder}`);
      continue;
    }
    charged += bridge.cost;
    if (builder === undefined || !isIndex(builder, game.players - 1)) fail(`bridge ${bridge.id} has no valid builder`);
    const building = builder === undefined ? null : state.beavers[builder]?.construction ?? null;
    if (status === 'BUILDING' && building?.bridgeId !== bridge.id) {
      fail(`bridge ${bridge.id} is BUILDING but slot ${String(builder)} is not building it`);
    }
  }
  if (Object.keys(state.bridges).length !== manifest.bridges.length) fail('bridge states differ from the manifest');
  for (const id of Object.keys(state.bridgeBuilders)) {
    if (state.bridges[id] === undefined || state.bridges[id] === 'CLOSED') fail(`builder recorded for ${id}`);
  }
  if (state.spent.length !== charged) fail(`spent ${state.spent.length} logs but started bridges cost ${charged}`);

  // Beavers.
  const expected = new Uint8Array(side * side);
  for (let i = 0; i < expected.length; i += 1) {
    const tile = manifest.world.tiles[i];
    expected[i] = tile !== undefined && isWalkableTile(tile) ? 0 : 1;
  }
  for (const bridge of manifest.bridges) {
    if (state.bridges[bridge.id] === 'OPEN') for (const cell of bridge.cells) expected[cell] = 0;
  }
  if (game.blocked.length !== expected.length || expected.some((v, i) => game.blocked[i] !== v)) {
    fail('blocked tiles disagree with the terrain and OPEN bridges');
  }
  const r = rules.playerRadius;
  const span = side * size;
  let bumps = 0;
  for (const beaver of state.beavers) {
    const label = `slot ${beaver.slot}`;
    const { metrics } = beaver;
    if (beaver.score !== beaver.banked.length) fail(`${label} score ${beaver.score} differs from banked ${beaver.banked.length}`);
    if (beaver.carried.length > rules.carryLimit) fail(`${label} carries ${beaver.carried.length} logs`);
    const x = beaver.playerX;
    const y = beaver.playerY;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < r || y < r || x > span - r || y > span - r) {
      fail(`${label} at (${x}, ${y}) is not inside the world`);
    } else if (boxOverlapsBlocked(rules, expected, x, y)) {
      fail(`${label} at (${x}, ${y}) overlaps blocked terrain`);
    }
    if (!isIndex(beaver.direction, rules.idleDirection)) fail(`${label} direction ${beaver.direction}`);
    if (!isIndex(beaver.facing, rules.directionCount - 1)) fail(`${label} facing ${beaver.facing}`);
    if (!isIndex(beaver.bumpCooldown, LIVE_RULES.bumpCooldownTicks - 1)) fail(`${label} bumpCooldown ${beaver.bumpCooldown}`);
    const construction = beaver.construction;
    if (construction !== null) {
      if (state.bridges[construction.bridgeId] !== 'BUILDING' || state.bridgeBuilders[construction.bridgeId] !== beaver.slot) {
        fail(`${label} builds ${construction.bridgeId}, which is not its BUILDING bridge`);
      }
      if (!isIndex(construction.ticksLeft, rules.buildTicks) || construction.ticksLeft === 0) {
        fail(`${label} construction ticksLeft ${construction.ticksLeft}`);
      }
    }
    // Flows: pickups - scattered - spent on its bridges = train + bank.
    const own = manifest.bridges.filter((bridge) => state.bridgeBuilders[bridge.id] === beaver.slot);
    const ownCost = own.reduce((sum, bridge) => sum + bridge.cost, 0);
    if (metrics.pickups - metrics.logsLost - ownCost !== beaver.carried.length + beaver.banked.length) {
      fail(`${label} pickups ${metrics.pickups}, lost ${metrics.logsLost} and spent ${ownCost} do not balance`);
    }
    const opened = own.filter((bridge) => state.bridges[bridge.id] === 'OPEN').length;
    if (metrics.bridgesBuilt !== opened) fail(`${label} bridgesBuilt ${metrics.bridgesBuilt} but opened ${opened}`);
    if ((metrics.deposits === 0) !== (beaver.score === 0)) fail(`${label} deposits disagree with score`);
    if ((metrics.deposits === 0) !== (metrics.firstDepositTick === null)) fail(`${label} firstDepositTick disagrees`);
    if (metrics.bestHaul > rules.carryLimit || metrics.bestHaul > beaver.score) fail(`${label} bestHaul ${metrics.bestHaul}`);
    if (metrics.deposits > 0 && metrics.bestHaul * metrics.deposits < beaver.score) fail(`${label} bestHaul too small`);
    bumps += metrics.bumps;
  }
  if (bumps % 2 !== 0) fail(`bump counts sum to an odd ${bumps}`);

  if (!isIndex(state.tick, rules.durationTicks)) fail(`tick ${state.tick}`);
  if (state.finished !== (state.tick === rules.durationTicks)) fail(`finished is ${state.finished} at tick ${state.tick}`);

  if (previous !== undefined) {
    if (state.tick < previous.tick) fail('tick went back');
    if (previous.finished && !state.finished) fail('a finished match resumed');
    if (!startsWith(state.spent, previous.spent)) fail('spent logs were removed or reordered');
    for (const id of Object.keys(previous.bridges)) {
      const now = state.bridges[id];
      const was = previous.bridges[id];
      if (now !== undefined && was !== undefined && RANK[now] < RANK[was]) fail(`bridge ${id} went back to ${now}`);
      if (previous.bridgeBuilders[id] !== undefined && state.bridgeBuilders[id] !== previous.bridgeBuilders[id]) {
        fail(`bridge ${id} changed builder`);
      }
    }
    state.beavers.forEach((beaver, i) => {
      const was = previous.beavers[i];
      if (was === undefined) return;
      if (beaver.score < was.score) fail(`slot ${i} score decreased from ${was.score} to ${beaver.score}`);
      if (!startsWith(beaver.banked, was.banked)) fail(`slot ${i} banked logs were removed or reordered`);
      for (const key of ['pickups', 'deposits', 'bestHaul', 'bridgesBuilt', 'bumps', 'logsLost'] as const) {
        if (beaver.metrics[key] < was.metrics[key]) fail(`slot ${i} metric ${key} decreased`);
      }
    });
  }
  return problems;
};
