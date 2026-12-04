import type { Rules } from '../../contracts/rules.ts';
import { boxOverlapsBlocked } from '../movement.ts';

/**
 * Terrain searches for bb-live-1: deterministic spawn points and the tiles
 * reachable from a point. Integer arithmetic only; every search visits
 * tiles in a fixed order so all clients and the server agree.
 */

export type Point = { x: number; y: number };

const NEIGHBOURS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

/**
 * Tile offsets of a square spiral in screen coordinates (y grows down):
 * (0,0), then 1 east, 1 south, 2 west, 2 north, 3 east, 3 south, ... Long
 * enough to reach every tile of the world from any start tile.
 */
const spiral = (side: number): readonly (readonly [number, number])[] => {
  const limit = (2 * side + 1) * (2 * side + 1);
  const out: [number, number][] = [[0, 0]];
  let x = 0;
  let y = 0;
  let run = 1;
  let turn = 0;
  while (out.length < limit) {
    for (let leg = 0; leg < 2 && out.length < limit; leg += 1) {
      const [dx, dy] = NEIGHBOURS[turn % 4]!;
      for (let i = 0; i < run && out.length < limit; i += 1) {
        x += dx;
        y += dy;
        out.push([x, y]);
      }
      turn += 1;
    }
    run += 1;
  }
  return out;
};

const SPIRALS = new Map<number, readonly (readonly [number, number])[]>();
export const spiralOffsets = (side: number): readonly (readonly [number, number])[] => {
  let offsets = SPIRALS.get(side);
  if (offsets === undefined) {
    offsets = spiral(side);
    SPIRALS.set(side, offsets);
  }
  return offsets;
};

/** Tile index under a world point, or -1 outside the world. */
export const tileAt = (rules: Rules, x: number, y: number): number => {
  const side = rules.worldTiles;
  const col = Math.floor(x / rules.tileSize);
  const row = Math.floor(y / rules.tileSize);
  return col < 0 || row < 0 || col >= side || row >= side ? -1 : row * side + col;
};

/**
 * Tiles 4-connected to `from` through walkable tiles (breadth-first, E S W
 * N). A beaver's box fits through any one-tile gap, so these are exactly
 * the tiles a beaver standing on `from` can walk to right now.
 */
export const reachableTiles = (rules: Rules, blocked: Uint8Array, from: number): Uint8Array => {
  const side = rules.worldTiles;
  const seen = new Uint8Array(side * side);
  if (from < 0 || from >= seen.length || blocked[from] === 1) return seen;
  const queue = [from];
  seen[from] = 1;
  for (let head = 0; head < queue.length; head += 1) {
    const tile = queue[head]!;
    const col = tile % side;
    const row = (tile - col) / side;
    for (const [dx, dy] of NEIGHBOURS) {
      const c = col + dx;
      const r = row + dy;
      if (c < 0 || r < 0 || c >= side || r >= side) continue;
      const next = r * side + c;
      if (seen[next] === 1 || blocked[next] === 1) continue;
      seen[next] = 1;
      queue.push(next);
    }
  }
  return seen;
};

/**
 * Spawn points for `players` beavers: walking the spiral of whole-tile
 * offsets from `start`, a point is taken when the beaver's box there is
 * inside the world and clear of blocked terrain, its tile is reachable from
 * the start tile, and it is at least one tile from every point already
 * taken. Slot 0 is therefore `start` itself. Throws if the map cannot host
 * that many beavers.
 */
export const spawnPoints = (rules: Rules, blocked: Uint8Array, start: Point, players: number): Point[] => {
  const size = rules.tileSize;
  const r = rules.playerRadius;
  const span = rules.worldTiles * size;
  const reach = reachableTiles(rules, blocked, tileAt(rules, start.x, start.y));
  const points: Point[] = [];
  for (const [dx, dy] of spiralOffsets(rules.worldTiles)) {
    const x = start.x + dx * size;
    const y = start.y + dy * size;
    if (x < r || y < r || x > span - r || y > span - r) continue;
    if (reach[tileAt(rules, x, y)] !== 1 || boxOverlapsBlocked(rules, blocked, x, y)) continue;
    if (points.some((p) => (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y) < size * size)) continue;
    points.push({ x, y });
    if (points.length === players) return points;
  }
  throw new Error(`The map has only ${points.length} legal spawn points for ${players} beavers`);
};
