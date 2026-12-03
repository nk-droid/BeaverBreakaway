import type { DailyManifest, Position } from '../contracts/manifest.ts';
import { isWalkableTile, type Rules } from '../contracts/rules.ts';

/**
 * Tile-level topology for content checks.
 *
 * The beaver's collision box (half-extent 287) is narrower than a tile
 * (1,024), so it fits inside any passable tile and can cross any edge
 * shared by two passable tiles. Movement resolves X then Y, so the box can
 * never slip between two diagonal tiles past a blocked corner. Reachable box
 * positions are therefore exactly the 4-connected components of passable
 * tiles. Both keyboard and touch input include the four cardinal
 * directions, so this reachability is the same for every input scheme.
 */

export type Grid = {
  side: number;
  size: number;
  tiles: readonly number[];
  /** Tile index -> bridge ID for every bridge cell. */
  bridgeCell: ReadonlyMap<number, string>;
};

export const gridOf = (manifest: DailyManifest, rules: Rules): Grid => {
  const bridgeCell = new Map<number, string>();
  for (const bridge of manifest.bridges) {
    for (const cell of bridge.cells) if (!bridgeCell.has(cell)) bridgeCell.set(cell, bridge.id);
  }
  return { side: rules.worldTiles, size: rules.tileSize, tiles: manifest.world.tiles, bridgeCell };
};

export const tileXY = (grid: Grid, index: number): [number, number] => [index % grid.side, Math.floor(index / grid.side)];

/** Tile index containing a world position. */
export const tileOf = (grid: Grid, position: Position): number =>
  Math.floor(position.positionY / grid.size) * grid.side + Math.floor(position.positionX / grid.size);

/** Passable with the given bridges open: land, or a cell of an open bridge. */
export const passable = (grid: Grid, open: ReadonlySet<string>, index: number): boolean => {
  if (isWalkableTile(grid.tiles[index]!)) return true;
  const bridge = grid.bridgeCell.get(index);
  return bridge !== undefined && open.has(bridge);
};

export const neighbours = (grid: Grid, index: number): number[] => {
  const [x, y] = tileXY(grid, index);
  const out: number[] = [];
  if (x > 0) out.push(index - 1);
  if (x < grid.side - 1) out.push(index + 1);
  if (y > 0) out.push(index - grid.side);
  if (y < grid.side - 1) out.push(index + grid.side);
  return out;
};

/**
 * Breadth-first tile distances from `sources` over passable tiles with the
 * given bridges open; -1 where unreachable.
 */
export const distancesFrom = (grid: Grid, open: ReadonlySet<string>, sources: readonly number[]): Int32Array => {
  const dist = new Int32Array(grid.side * grid.side).fill(-1);
  const queue: number[] = [];
  for (const source of sources) {
    if (dist[source] === -1 && passable(grid, open, source)) {
      dist[source] = 0;
      queue.push(source);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const at = queue[head]!;
    for (const next of neighbours(grid, at)) {
      if (dist[next] === -1 && passable(grid, open, next)) {
        dist[next] = dist[at]! + 1;
        queue.push(next);
      }
    }
  }
  return dist;
};

/**
 * Tiles overlapped by the collision box centred at a position, using the
 * half-open box [p - r, p + r). Null if the box leaves the world.
 */
export const boxTiles = (grid: Grid, position: Position, radius: number): number[] | null => {
  const span = grid.side * grid.size;
  const { positionX: x, positionY: y } = position;
  if (x - radius < 0 || y - radius < 0 || x + radius > span || y + radius > span) return null;
  const out: number[] = [];
  for (let ty = Math.floor((y - radius) / grid.size); ty <= Math.floor((y + radius - 1) / grid.size); ty += 1) {
    for (let tx = Math.floor((x - radius) / grid.size); tx <= Math.floor((x + radius - 1) / grid.size); tx += 1) {
      out.push(ty * grid.side + tx);
    }
  }
  return out;
};

/** Exact squared distance between two positions. */
export const distanceSquared = (a: Position, b: Position): number => {
  const dx = a.positionX - b.positionX;
  const dy = a.positionY - b.positionY;
  return dx * dx + dy * dy;
};

/** Exact squared distance from a position to the nearest point of a tile square. */
export const tileDistanceSquared = (grid: Grid, index: number, position: Position): number => {
  const [tx, ty] = tileXY(grid, index);
  const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);
  const nx = clamp(position.positionX, tx * grid.size, (tx + 1) * grid.size);
  const ny = clamp(position.positionY, ty * grid.size, (ty + 1) * grid.size);
  return distanceSquared(position, { positionX: nx, positionY: ny });
};

/** Ticks to walk a tile distance at the rules speed (orthogonal steps). */
export const ticksForTiles = (tiles: number, rules: Rules): number =>
  Math.ceil((tiles * rules.tileSize) / rules.speedPerTick);
