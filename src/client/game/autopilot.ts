import { runAutopilot } from '../../shared/challenges/autopilot.ts';
import { strategiesFor } from '../../shared/challenges/routes.ts';
import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';
import type { Game } from '../../shared/contracts/engine.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { quantizeDirection } from '../input/quantize.ts';
import type { ControlSource } from './driver.ts';

/**
 * A scripted player for tests, screenshots and the harness: it steers
 * through tile waypoints with the same quantizer as real controls, presses
 * build where told and waits. It only produces input samples, so a round it
 * plays is an ordinary transcript that replays identically on the server.
 */

export type RouteStep =
  /** Head for the centre of tile (x, y) until within `ARRIVE` units. */
  | { to: [number, number] }
  /** Press build once on the next sample. */
  | { build: true }
  /** Stay idle for this many samples. */
  | { wait: number };

const TILE = 1024;
/** More than half of one sample's travel (3 ticks x 128 units), so a waypoint can never be stepped over. */
const ARRIVE = 240;

export const createAutopilot = (route: readonly RouteStep[], game: () => Game): ControlSource => {
  let step = 0;
  let waited = 0;
  return () => {
    for (;;) {
      const current = route[step];
      if (current === undefined) return { direction: IDLE_DIRECTION, build: false };
      if ('build' in current) {
        step += 1;
        return { direction: IDLE_DIRECTION, build: true };
      }
      if ('wait' in current) {
        if (waited < current.wait) {
          waited += 1;
          return { direction: IDLE_DIRECTION, build: false };
        }
        waited = 0;
        step += 1;
        continue;
      }
      const { playerX, playerY } = game().state;
      const dx = current.to[0] * TILE + TILE / 2 - playerX;
      const dy = current.to[1] * TILE + TILE / 2 - playerY;
      if (Math.hypot(dx, dy) <= ARRIVE) {
        step += 1;
        continue;
      }
      return { direction: quantizeDirection(dx, dy), build: false };
    }
  };
};

/**
 * Any daily (harness `?autopilot=plan`): the content simulator's best
 * route that builds a bridge (or its best route, if none does), replayed
 * sample by sample. Like the scripted pilot it only produces input samples.
 */
export const createPlanAutopilot = (manifest: DailyManifest): ControlSource => {
  const runs = strategiesFor(manifest).map((plan) => runAutopilot(manifest, plan));
  const building = runs.filter((run) => run.summary.bridgesBuilt > 0);
  const best = (building.length > 0 ? building : runs).reduce((a, b) => (b.summary.score > a.summary.score ? b : a));
  let next = 0;
  return () => {
    const frame = best.frames[next];
    next += 1;
    return frame ? { direction: frame.direction, build: frame.build } : { direction: IDLE_DIRECTION, build: false };
  };
};

/**
 * A full round on the m0 fixture ("The Shortcut"): gather the west logs,
 * build the three-log bridge, raid the east grove, bank, then sweep the
 * south-west. Used by tests and the harness autopilot.
 */
export const SHORTCUT_ROUTE: readonly RouteStep[] = [
  { to: [4, 6] },
  { to: [3, 4] },
  { to: [5, 3] },
  { to: [7, 4] },
  { to: [8, 5] },
  { to: [10, 8] },
  { build: true },
  { wait: 6 },
  { to: [13, 8] },
  { to: [15, 8] },
  { to: [16, 7] },
  { to: [18, 6] },
  { to: [19, 5] },
  { to: [17, 4] },
  { to: [16, 5] },
  { to: [15, 4] },
  { to: [14, 7] },
  { to: [13, 8] },
  { to: [10, 8] },
  { to: [6, 8] },
  { to: [5, 9] },
  { to: [6, 13] },
  { to: [4, 15] },
  { to: [2, 14] },
  { to: [5, 10] },
  { to: [9, 8] },
  { to: [13, 8] },
  { to: [17, 9] },
  { to: [16, 10] },
  { to: [18, 10] },
  { to: [19, 11] },
  { to: [20, 8] },
  { to: [21, 7] },
  { to: [14, 8] },
  { to: [10, 8] },
  { to: [5, 9] },
  { to: [6, 14] },
  { to: [8, 16] },
  { to: [13, 18] },
  { to: [17, 19] },
  { to: [18, 21] },
  { to: [19, 20] },
  { to: [21, 20] },
  { to: [20, 18] },
  { to: [12, 18] },
  { to: [7, 12] },
  { to: [5, 10] },
];

/**
 * A greedy round on the m0 fixture that fills the train and never banks:
 * shows the full-train hint and the final-seconds return-home warning.
 */
export const HOARD_ROUTE: readonly RouteStep[] = [
  ...SHORTCUT_ROUTE.slice(0, 16),
  { to: [17, 9] },
  { to: [16, 10] },
  { to: [18, 10] },
  { to: [19, 11] },
  { to: [20, 8] },
  { to: [21, 7] },
  { to: [17, 12] },
];
