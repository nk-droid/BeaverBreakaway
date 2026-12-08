import type { Rules } from '../contracts/rules.ts';

/**
 * bb-rules-1 movement and collision (D-004, engine.ts step 3).
 *
 * The beaver is an axis-aligned square of half-extent r covering the
 * half-open box [x - r, x + r) x [y - r, y + r); tile t covers
 * [t * tileSize, (t + 1) * tileSize). Movement applies dx and resolves it,
 * then applies dy and resolves it, then clamps the box inside the world.
 *
 * Resolution only inspects the tile columns (or rows) that the leading edge
 * newly enters, in travel order, and snaps the box flush to the first
 * blocked one. A step is at most 128 units, well under one tile, so nothing
 * can be skipped, and a box that started legal can only collide on its
 * leading edge. Tiles outside the world count as blocked: that makes the X
 * pass stop at the world edge exactly where the final clamp would put it and
 * keeps every tile lookup in bounds; the clamp then never changes anything.
 */

const isBlocked = (blocked: Uint8Array, side: number, col: number, row: number): boolean =>
  col < 0 || row < 0 || col >= side || row >= side || blocked[row * side + col] === 1;

/** True if any tile in column `col`, rows top..bottom, is blocked. */
const columnBlocked = (
  blocked: Uint8Array,
  side: number,
  col: number,
  top: number,
  bottom: number
): boolean => {
  for (let row = top; row <= bottom; row += 1) {
    if (isBlocked(blocked, side, col, row)) return true;
  }
  return false;
};

/** True if any tile in row `row`, columns left..right, is blocked. */
const rowBlocked = (
  blocked: Uint8Array,
  side: number,
  row: number,
  left: number,
  right: number
): boolean => {
  for (let col = left; col <= right; col += 1) {
    if (isBlocked(blocked, side, col, row)) return true;
  }
  return false;
};

/** Moves along one axis, given the perpendicular tile span the box covers. */
const resolveAxis = (
  position: number,
  delta: number,
  r: number,
  size: number,
  blockedAt: (line: number) => boolean
): number => {
  const next = position + delta;
  if (delta > 0) {
    const from = Math.floor((position + r - 1) / size) + 1;
    const to = Math.floor((next + r - 1) / size);
    for (let line = from; line <= to; line += 1) {
      if (blockedAt(line)) return line * size - r;
    }
  } else if (delta < 0) {
    const from = Math.floor((position - r) / size) - 1;
    const to = Math.floor((next - r) / size);
    for (let line = from; line >= to; line -= 1) {
      if (blockedAt(line)) return (line + 1) * size + r;
    }
  }
  return next;
};

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

/**
 * Returns the resolved position after moving by (dx, dy) from (x, y).
 * Pure integer arithmetic; `blocked` is the live per-tile blocked map.
 */
export const moveBox = (
  rules: Rules,
  blocked: Uint8Array,
  x: number,
  y: number,
  dx: number,
  dy: number
): { x: number; y: number } => {
  const r = rules.playerRadius;
  const size = rules.tileSize;
  const side = rules.worldTiles;
  let nx = x;
  let ny = y;
  if (dx !== 0) {
    const top = Math.floor((ny - r) / size);
    const bottom = Math.floor((ny + r - 1) / size);
    nx = resolveAxis(nx, dx, r, size, (col) => columnBlocked(blocked, side, col, top, bottom));
    // Corner assist on pure cardinal X movement: when grazing one blocked corner by <= half-width,
    // glide smoothly toward the adjacent open lane without ever overlapping blocked terrain.
    if (dy === 0 && nx !== x + dx && top < bottom) {
      const hitCol = dx > 0 ? Math.floor((nx + r) / size) : Math.floor((nx - r - 1) / size);
      const topBlocked = isBlocked(blocked, side, hitCol, top);
      const botBlocked = isBlocked(blocked, side, hitCol, bottom);
      if (topBlocked !== botBlocked) {
        const left = Math.floor((nx - r) / size);
        const right = Math.floor((nx + r - 1) / size);
        const speed = Math.abs(dx);
        if (topBlocked) {
          const overlap = (top + 1) * size - (ny - r);
          if (overlap > 0 && overlap <= r) {
            ny = resolveAxis(ny, Math.min(speed, overlap), r, size, (row) => rowBlocked(blocked, side, row, left, right));
          }
        } else {
          const overlap = ny + r - bottom * size;
          if (overlap > 0 && overlap <= r) {
            ny = resolveAxis(ny, -Math.min(speed, overlap), r, size, (row) => rowBlocked(blocked, side, row, left, right));
          }
        }
      }
    }
  }
  if (dy !== 0) {
    const left = Math.floor((nx - r) / size);
    const right = Math.floor((nx + r - 1) / size);
    ny = resolveAxis(ny, dy, r, size, (row) => rowBlocked(blocked, side, row, left, right));
    // Corner assist on pure cardinal Y movement.
    if (dx === 0 && ny !== y + dy && left < right) {
      const hitRow = dy > 0 ? Math.floor((ny + r) / size) : Math.floor((ny - r - 1) / size);
      const leftBlocked = isBlocked(blocked, side, left, hitRow);
      const rightBlocked = isBlocked(blocked, side, right, hitRow);
      if (leftBlocked !== rightBlocked) {
        const top = Math.floor((ny - r) / size);
        const bottom = Math.floor((ny + r - 1) / size);
        const speed = Math.abs(dy);
        if (leftBlocked) {
          const overlap = (left + 1) * size - (nx - r);
          if (overlap > 0 && overlap <= r) {
            nx = resolveAxis(nx, Math.min(speed, overlap), r, size, (col) => columnBlocked(blocked, side, col, top, bottom));
          }
        } else {
          const overlap = nx + r - right * size;
          if (overlap > 0 && overlap <= r) {
            nx = resolveAxis(nx, -Math.min(speed, overlap), r, size, (col) => columnBlocked(blocked, side, col, top, bottom));
          }
        }
      }
    }
  }
  const span = side * size;
  return { x: clamp(nx, r, span - r), y: clamp(ny, r, span - r) };
};

/** True if the player's box overlaps a blocked tile or leaves the world. */
export const boxOverlapsBlocked = (
  rules: Rules,
  blocked: Uint8Array,
  x: number,
  y: number
): boolean => {
  const r = rules.playerRadius;
  const size = rules.tileSize;
  const side = rules.worldTiles;
  const left = Math.floor((x - r) / size);
  const right = Math.floor((x + r - 1) / size);
  const top = Math.floor((y - r) / size);
  const bottom = Math.floor((y + r - 1) / size);
  for (let row = top; row <= bottom; row += 1) {
    if (rowBlocked(blocked, side, row, left, right)) return true;
  }
  return false;
};
