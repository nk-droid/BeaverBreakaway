import type { ValidationIssue } from '../contracts/api.ts';
import { MAX_MANIFEST_BYTES, parseManifest, type DailyManifest } from '../contracts/manifest.ts';
import { RULES, Tile, isWalkableTile } from '../contracts/rules.ts';
import {
  boxTiles,
  distanceSquared,
  distancesFrom,
  gridOf,
  neighbours,
  tileDistanceSquared,
  tileOf,
  tileXY,
  ticksForTiles,
} from './grid.ts';

/**
 * Content validation (DAILY_CHALLENGES.md "Content validation", checks 1-8
 * and 10; check 9, scripted replay, belongs to the route simulator).
 *
 * Layered on parseManifest, which covers schema, ranges, versions, unique
 * IDs and the content hash (checks 1, 2 and 8 in part). This module adds
 * the map design checks. Every issue names a field (`logs[3]`,
 * `bridges[0].anchors[1]`) or an area (`logs`, `bridges`) and gives tile
 * coordinates as (x,y) with x east and y south.
 *
 * Topology is tile-level and exact for the bb-rules-1 collision box (see
 * grid.ts). Time figures are estimates from orthogonal tile paths, which
 * never undercount distance; the route simulator measures real routes.
 */

export type BridgeAnalysis = {
  id: string;
  cost: number;
  /** An anchor can be reached before anything is built. */
  reachableBeforeBuilding: boolean;
  /** Some affordable build order opens this bridge. */
  fundable: boolean;
  /** Tile steps between the anchors with every bridge closed, or null if there is no way round. */
  wayRoundTiles: number | null;
  /** Tile steps between the anchors across this bridge. */
  crossingTiles: number;
  /** Logs that can be reached with every bridge open but not without this one. */
  logsUnlocked: number;
  /** Logs that become reachable when this bridge is the only one built. */
  logsOpenedAlone: number;
};

export type ChallengeAnalysis = {
  totalLogs: number;
  /** Logs reachable from the start without building. */
  freeLogs: number;
  /** Logs reachable through some affordable build order. */
  reachableLogs: number;
  /** Estimated ticks from the start to the quickest first deposit (start -> log -> lodge). */
  firstDepositTicks: number | null;
  bridges: BridgeAnalysis[];
  payloadBytes: number;
};

export type ChallengeValidation = {
  /** True when no issue has severity `error`. */
  ok: boolean;
  manifest: DailyManifest | null;
  issues: ValidationIssue[];
  analysis: ChallengeAnalysis | null;
};

export type ValidateOptions = {
  /** Serialized manifest limit in bytes (default MAX_MANIFEST_BYTES). */
  maxBytes?: number;
};

/** A bridge that saves fewer tile steps than this over the way round gets a warning. */
export const MIN_USEFUL_SAVING_TILES = 4;

const TILE_NAMES = ['grass', 'path', 'water', 'tree', 'rock'];

/** UTF-8 byte length without TextEncoder (shared code has no DOM or Node types). */
export const utf8Length = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
};

const listIds = (ids: readonly string[]): string =>
  ids.length <= 6 ? ids.join(', ') : `${ids.slice(0, 6).join(', ')} and ${ids.length - 6} more`;

/** Every ordering of every subset of `items`, including the empty one. */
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

export const validateChallenge = (input: unknown, options: ValidateOptions = {}): ChallengeValidation => {
  const parsed = parseManifest(input);
  if (!parsed.ok) {
    return {
      ok: false,
      manifest: null,
      issues: parsed.errors.map((error) => ({ ...error, severity: 'error' as const })),
      analysis: null,
    };
  }
  const manifest = parsed.value;
  const rules = RULES[manifest.rulesVersion];
  const grid = gridOf(manifest, rules);
  const issues: ValidationIssue[] = [];
  const error = (path: string, message: string): void => {
    issues.push({ path, message, severity: 'error' });
  };
  const warn = (path: string, message: string): void => {
    issues.push({ path, message, severity: 'warning' });
  };
  const at = (index: number): string => {
    const [x, y] = tileXY(grid, index);
    return `(${x},${y})`;
  };
  const tileName = (index: number): string => TILE_NAMES[grid.tiles[index]!] ?? 'unknown';
  const isLand = (index: number): boolean => isWalkableTile(grid.tiles[index]!);
  const none = new Set<string>();

  // 8. Payload limit (entity counts are enforced by parseManifest).
  const payloadBytes = utf8Length(JSON.stringify(manifest));
  const maxBytes = options.maxBytes ?? MAX_MANIFEST_BYTES;
  if (payloadBytes > maxBytes) error('', `manifest is ${payloadBytes} bytes; the limit is ${maxBytes}`);

  // 2. Logs lie on walkable land.
  const logTiles = manifest.logs.map((log) => tileOf(grid, log));
  manifest.logs.forEach((log, i) => {
    const tile = logTiles[i]!;
    if (!isLand(tile)) error(`logs[${i}]`, `${log.id} at ${at(tile)} lies on ${tileName(tile)}, not walkable land`);
  });

  // 10. Nothing important sits in the outer tile ring, where letterboxing,
  // rounded corners or overlays can hide it on some devices.
  const edge = (index: number): boolean => {
    const [x, y] = tileXY(grid, index);
    return x === 0 || y === 0 || x === grid.side - 1 || y === grid.side - 1;
  };
  const edgeMessage = 'lies in the outer tile ring, where some screens can hide it';
  manifest.logs.forEach((log, i) => {
    if (edge(logTiles[i]!)) error(`logs[${i}]`, `${log.id} at ${at(logTiles[i]!)} ${edgeMessage}`);
  });
  const lodgeTile = tileOf(grid, manifest.lodge);
  const startTile = tileOf(grid, manifest.playerStart);
  if (edge(lodgeTile)) error('lodge', `the lodge at ${at(lodgeTile)} ${edgeMessage}`);
  if (edge(startTile)) error('playerStart', `the start at ${at(startTile)} ${edgeMessage}`);

  // 3. Legal start, lodge on land, start connected to the lodge.
  if (!isLand(lodgeTile)) error('lodge', `the lodge at ${at(lodgeTile)} stands on ${tileName(lodgeTile)}, not walkable land`);
  const startBox = boxTiles(grid, manifest.playerStart, rules.playerRadius);
  let startOk = true;
  if (startBox === null) {
    startOk = false;
    error('playerStart', `the beaver's collision box at the start leaves the world`);
  } else {
    for (const tile of startBox) {
      if (!isLand(tile)) {
        startOk = false;
        error('playerStart', `the beaver's collision box at the start overlaps ${tileName(tile)} at ${at(tile)}`);
      }
    }
  }
  const startSources = startOk && startBox ? startBox : [];
  const free = distancesFrom(grid, none, startSources);
  if (startOk && isLand(lodgeTile) && free[lodgeTile]! < 0) {
    error('playerStart', `the start at ${at(startTile)} has no walkable route to the lodge at ${at(lodgeTile)} without building`);
  }

  // 4. Bridges span water between two legal anchors on opposite banks.
  const owner = new Map<number, number>();
  const bridgeAnalysis: BridgeAnalysis[] = [];
  manifest.bridges.forEach((bridge, b) => {
    const path = `bridges[${b}]`;
    const cells = new Set(bridge.cells);
    bridge.cells.forEach((cell, j) => {
      if (grid.tiles[cell] !== Tile.WATER) error(`${path}.cells[${j}]`, `${bridge.id} cell ${at(cell)} is ${tileName(cell)}, not water`);
      const other = owner.get(cell);
      if (other !== undefined) {
        error(`${path}.cells[${j}]`, `${bridge.id} cell ${at(cell)} already belongs to ${manifest.bridges[other]!.id}`);
      } else owner.set(cell, b);
      if (cell === lodgeTile || tileDistanceSquared(grid, cell, manifest.lodge) <= manifest.lodge.bankRadius ** 2) {
        error(`${path}.cells[${j}]`, `${bridge.id} cell ${at(cell)} overlaps the lodge's deposit zone`);
      }
    });
    // Cells form one 4-connected span.
    const first = bridge.cells[0]!;
    const seen = new Set([first]);
    const queue = [first];
    for (let head = 0; head < queue.length; head += 1) {
      for (const next of neighbours(grid, queue[head]!)) {
        if (cells.has(next) && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    if (seen.size !== cells.size) error(`${path}.cells`, `${bridge.id} cells are not one connected span`);

    const anchorTiles = bridge.anchors.map((anchor) => tileOf(grid, anchor));
    let anchorsOk = true;
    anchorTiles.forEach((tile, j) => {
      const apath = `${path}.anchors[${j}]`;
      if (!isLand(tile)) {
        anchorsOk = false;
        error(apath, `${bridge.id} anchor at ${at(tile)} is ${tileName(tile)}, not walkable land`);
      } else if (!neighbours(grid, tile).some((n) => cells.has(n))) {
        anchorsOk = false;
        error(apath, `${bridge.id} anchor at ${at(tile)} is not next to any of its cells`);
      }
      if (edge(tile)) error(apath, `${bridge.id} anchor at ${at(tile)} ${edgeMessage}`);
    });
    const [a0, a1] = anchorTiles as [number, number];
    if (a0 === a1) {
      anchorsOk = false;
      error(`${path}.anchors[1]`, `${bridge.id} anchors share the tile ${at(a0)}; they must be on opposite banks`);
    }
    const crossingTiles = bridge.cells.length + 1;
    let wayRoundTiles: number | null = null;
    if (anchorsOk) {
      const round = distancesFrom(grid, none, [a0])[a1]!;
      wayRoundTiles = round < 0 ? null : round;
      if (wayRoundTiles !== null && wayRoundTiles <= crossingTiles) {
        error(`${path}.anchors`, `${bridge.id} anchors at ${at(a0)} and ${at(a1)} are on the same bank: walking round takes ${wayRoundTiles} steps, crossing ${crossingTiles}`);
      } else if (wayRoundTiles !== null && wayRoundTiles - crossingTiles < MIN_USEFUL_SAVING_TILES) {
        warn(`${path}`, `${bridge.id} saves only ${wayRoundTiles - crossingTiles} tile steps over the way round`);
      }
    }
    bridgeAnalysis.push({
      id: bridge.id,
      cost: bridge.cost,
      reachableBeforeBuilding: anchorTiles.some((tile) => free[tile]! >= 0),
      fundable: false,
      wayRoundTiles,
      crossingTiles,
      logsUnlocked: 0,
      logsOpenedAlone: 0,
    });
  });

  // 5. Pickup and bridge activation zones stay clear of the deposit zone
  // (all three zones are closed discs, so they touch when the centre
  // distance is at most the sum of radii).
  const pickupClear = (rules.pickupRadius + manifest.lodge.bankRadius) ** 2;
  manifest.logs.forEach((log, i) => {
    if (distanceSquared(log, manifest.lodge) <= pickupClear) {
      error(`logs[${i}]`, `${log.id} at (${log.positionX},${log.positionY}) is within pickup reach of the lodge's deposit zone; it must be more than ${rules.pickupRadius + manifest.lodge.bankRadius} units from the lodge`);
    }
  });
  const anchorClear = (rules.bridgeActivation + manifest.lodge.bankRadius) ** 2;
  manifest.bridges.forEach((bridge, b) => {
    bridge.anchors.forEach((anchor, j) => {
      if (distanceSquared(anchor, manifest.lodge) <= anchorClear) {
        error(`bridges[${b}].anchors[${j}]`, `${bridge.id} activation zone overlaps the lodge's deposit zone; the anchor must be more than ${rules.bridgeActivation + manifest.lodge.bankRadius} units from the lodge`);
      }
    });
  });

  const structural = !issues.some((issue) => issue.severity === 'error');

  // 6. A nonempty collect-and-bank route exists without building.
  const fromLodge = isLand(lodgeTile) ? distancesFrom(grid, none, [lodgeTile]) : null;
  const reachable = (dist: Int32Array): number[] =>
    manifest.logs.flatMap((_, i) => (isLand(logTiles[i]!) && dist[logTiles[i]!]! >= 0 ? [i] : []));
  const freeLogs = startOk ? reachable(free) : [];
  let firstDepositTicks: number | null = null;
  if (fromLodge && startOk) {
    for (const i of freeLogs) {
      const tiles = free[logTiles[i]!]! + fromLodge[logTiles[i]!]!;
      const ticks = ticksForTiles(tiles, rules);
      if (fromLodge[logTiles[i]!]! >= 0 && (firstDepositTicks === null || ticks < firstDepositTicks)) firstDepositTicks = ticks;
    }
  }
  if (startOk && freeLogs.length === 0) {
    error('logs', 'no log can be reached without building, so no collect-and-bank route exists without spending');
  } else if (startOk && (firstDepositTicks === null || firstDepositTicks >= rules.durationTicks)) {
    error('logs', 'no free log can be carried to the lodge before time runs out');
  }

  // 7. Bridge investments can be funded from logs reachable before them.
  const bridgeIds = manifest.bridges.map((bridge) => bridge.id);
  const everything = new Set(bridgeIds);
  const allOpen = startOk ? reachable(distancesFrom(grid, everything, startSources)) : [];
  const fundedLogs = new Set<number>(freeLogs);
  if (startOk && structural) {
    const anchorTilesOf = new Map(manifest.bridges.map((bridge) => [bridge.id, bridge.anchors.map((a) => tileOf(grid, a))]));
    const costOf = new Map(manifest.bridges.map((bridge) => [bridge.id, bridge.cost]));
    /** Per bridge, the most logs available whenever one of its anchors was reachable. */
    const bestBudget = new Map<string, number>();
    for (const order of orderings(bridgeIds)) {
      const open = new Set<string>();
      let spent = 0;
      let feasible = true;
      for (const id of order) {
        const dist = distancesFrom(grid, open, startSources);
        const budget = reachable(dist).length - spent;
        const anchorReachable = anchorTilesOf.get(id)!.some((tile) => dist[tile]! >= 0);
        if (anchorReachable) bestBudget.set(id, Math.max(bestBudget.get(id) ?? 0, budget));
        if (!anchorReachable || budget < costOf.get(id)!) {
          feasible = false;
          break;
        }
        open.add(id);
        spent += costOf.get(id)!;
        bridgeAnalysis.find((bridge) => bridge.id === id)!.fundable = true;
      }
      if (feasible) for (const i of reachable(distancesFrom(grid, open, startSources))) fundedLogs.add(i);
    }
    if (manifest.bridges.length > 0 && !bridgeAnalysis.some((bridge) => bridge.fundable)) {
      const firstChoices = bridgeAnalysis.filter((bridge) => bridge.reachableBeforeBuilding);
      error(
        'bridges',
        firstChoices.length === 0
          ? 'softlock: no bridge anchor can be reached before building'
          : `softlock: ${freeLogs.length} logs can be collected before building, but the cheapest reachable bridge costs ${Math.min(...firstChoices.map((bridge) => bridge.cost))}`
      );
    }
    bridgeAnalysis.forEach((bridge, b) => {
      if (bridge.fundable) return;
      const budget = bestBudget.get(bridge.id);
      error(
        `bridges[${b}]`,
        budget === undefined
          ? `${bridge.id} can never be built: neither anchor can be reached`
          : `${bridge.id} can never be built: it costs ${bridge.cost} but at most ${budget} logs can be collected first`
      );
    });
    const locked = allOpen.filter((i) => !fundedLogs.has(i)).map((i) => manifest.logs[i]!.id);
    if (locked.length > 0) {
      error('logs', `${locked.length} logs are resource-locked behind bridges no affordable build order opens: ${listIds(locked)}`);
    }
    const allOpenSet = new Set(allOpen);
    const never = manifest.logs.filter((_, i) => isLand(logTiles[i]!) && !allOpenSet.has(i)).map((log) => log.id);
    if (never.length > 0) error('logs', `${never.length} logs can never be reached, even with every bridge open: ${listIds(never)}`);
    for (const bridge of bridgeAnalysis) {
      const without = new Set(bridgeIds.filter((id) => id !== bridge.id));
      bridge.logsUnlocked = allOpen.length - reachable(distancesFrom(grid, without, startSources)).length;
      bridge.logsOpenedAlone = reachable(distancesFrom(grid, new Set([bridge.id]), startSources)).length - freeLogs.length;
    }
  }

  const ok = !issues.some((issue) => issue.severity === 'error');
  return {
    ok,
    manifest,
    issues,
    analysis: {
      totalLogs: manifest.logs.length,
      freeLogs: freeLogs.length,
      reachableLogs: fundedLogs.size,
      firstDepositTicks,
      bridges: bridgeAnalysis,
      payloadBytes,
    },
  };
};
