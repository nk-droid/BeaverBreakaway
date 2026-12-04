import type { LiveGameState } from '../../shared/contracts/live.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { isWalkableTile } from '../../shared/contracts/rules.ts';
import { IDLE, quantizeDirection } from '../input/quantize.ts';
import type { LivePilot } from './runtime.ts';

/**
 * Harness-only input sources for live matches (`?livepilot=<name>`, honoured
 * only when the preview harness sets `__bbDebug`), so browser tests can play
 * real matches deterministically. They read the predicted state, but what
 * they choose is recorded and sent like any player's input, so the server's
 * replay and every client agree on the outcome.
 *
 *  - chase: picks up three logs, then waits at a rally point (halfway from
 *    the start to the map centre, outside the lodge's no-bump zone) until it
 *    has bumped someone there, then gathers and banks.
 *  - patrol: east and back every 1.6 s; east / idle: fixed directions.
 */

const squared = (dx: number, dy: number): number => dx * dx + dy * dy;

const nearestLog = (state: LiveGameState, x: number, y: number, tick: number): { x: number; y: number } | null => {
  let best: { x: number; y: number } | null = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const log of state.worldLogs) {
    if (log.lockedUntil > tick) continue;
    const d = squared(log.x - x, log.y - y);
    if (d < bestD) {
      bestD = d;
      best = log;
    }
  }
  return best;
};

const toward = (from: { x: number; y: number }, to: { x: number; y: number } | null): number =>
  to ? quantizeDirection(to.x - from.x, to.y - from.y, 64) : IDLE;

/** An open spot (a 3 x 3 block of walkable tiles) near halfway from the start to the centre, clear of the lodge. */
const rallyPoint = (manifest: DailyManifest): { x: number; y: number } => {
  const size = manifest.world.tileSizeUnits;
  const side = manifest.world.widthTiles;
  const walkable = (col: number, row: number): boolean => {
    const tile = manifest.world.tiles[row * side + col];
    return col >= 0 && row >= 0 && col < side && row < side && tile !== undefined && isWalkableTile(tile);
  };
  const centre = (side * size) / 2;
  const wantCol = Math.floor((manifest.playerStart.positionX + centre) / 2 / size);
  const wantRow = Math.floor((manifest.playerStart.positionY + centre) / 2 / size);
  const lodgeCol = manifest.lodge.positionX / size;
  const lodgeRow = manifest.lodge.positionY / size;
  for (let r = 0; r < side; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const col = wantCol + dx;
        const row = wantRow + dy;
        if ((col + 0.5 - lodgeCol) ** 2 + (row + 0.5 - lodgeRow) ** 2 < 3 * 3) continue;
        let open = true;
        for (let oy = -1; oy <= 1 && open; oy += 1) for (let ox = -1; ox <= 1 && open; ox += 1) open = walkable(col + ox, row + oy);
        if (open) return { x: (col + 0.5) * size, y: (row + 0.5) * size };
      }
    }
  }
  return { x: manifest.playerStart.positionX, y: manifest.playerStart.positionY };
};

export const createPilot = (name: string, manifest: DailyManifest): LivePilot | null => {
  const lodge = { x: manifest.lodge.positionX, y: manifest.lodge.positionY };
  const rally = rallyPoint(manifest);
  switch (name) {
    case 'idle':
      return () => ({ direction: IDLE, build: false });
    case 'east':
      return () => ({ direction: 0, build: false });
    case 'patrol':
      // East for 0.8 s, west for 0.8 s: always moving, never far from the start.
      return (sample) => ({ direction: Math.floor(sample / 8) % 2 === 0 ? 0 : 128, build: false });
    case 'chase': {
      // Straight lines plus a sidestep when blocked (a rock, a tree, the river bank).
      let last = { x: Number.NaN, y: Number.NaN };
      let detour = 0;
      let detourDirection = IDLE;
      let side = 64;
      const steer = (here: { x: number; y: number }, wanted: number): number => {
        const stuck = wanted !== IDLE && Math.abs(here.x - last.x) + Math.abs(here.y - last.y) < 40;
        last = here;
        if (detour > 0) {
          detour -= 1;
          return detourDirection;
        }
        if (!stuck) return wanted;
        detourDirection = (wanted + side) % 256;
        side = 256 - side;
        detour = 4;
        return detourDirection;
      };
      return (_sample, state, slot) => {
        const me = state.beavers[slot];
        if (!me) return { direction: IDLE, build: false };
        const here = { x: me.playerX, y: me.playerY };
        const carrying = me.carried.length;
        let wanted: number;
        if (carrying >= 3 && me.metrics.bumps === 0 && state.beavers.length > 1) {
          wanted = squared(rally.x - here.x, rally.y - here.y) < 200 * 200 ? IDLE : toward(here, rally);
        } else if (carrying >= 6 || (state.tick > 1500 && carrying > 0)) {
          wanted = toward(here, lodge);
        } else {
          wanted = toward(here, nearestLog(state, here.x, here.y, state.tick));
        }
        return { direction: steer(here, wanted), build: false };
      };
    }
    default:
      return null;
  }
};
