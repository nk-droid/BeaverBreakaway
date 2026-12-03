import type { DailyManifest } from './manifest.ts';
import type { Rules, RulesVersion } from './rules.ts';

/**
 * The deterministic engine contract (GAMEPLAY.md "Simulation design").
 * Implemented once in src/shared/game and used unchanged by the client
 * renderer, the server verifier and the content scripts.
 *
 * Per-tick order (tick t, starting at 0):
 *  1. If t % 3 === 0, read sample t / 3: it sets the held direction for
 *     ticks t..t+2; its build flag is a one-shot request for tick t only.
 *  2. If constructing: decrement ticksLeft; at 0 open the bridge (emit
 *     bridgeOpen, clear construction). Skip movement this tick.
 *  3. Otherwise move by DIRECTIONS[direction] (idle = 256 = no move):
 *     apply dx, resolve against blocked tiles; then dy, resolve; clamp the
 *     box inside the world. Resolution snaps the box flush to the blocking
 *     tile edge (moving +x: x = tileLeft - r; moving -x: x = tileRight + r).
 *  4. Collect: every world log with dist^2 <= pickupRadius^2, in ascending
 *     log ID order, while carried < carryLimit. Emit capacityReached on the
 *     pickup that fills the train.
 *  5. If this tick's build flag is set and not constructing: choose the
 *     CLOSED bridge with an anchor at dist^2 <= bridgeActivation^2 (nearest
 *     squared distance, then bridge ID). Succeeds only if carried >= cost:
 *     move `cost` IDs from the end of carried to spent, set BUILDING and
 *     construction ticksLeft = buildTicks. Otherwise emit buildFail and
 *     spend nothing.
 *  6. If carried is nonempty and dist^2(player, lodge) <= bankRadius^2:
 *     move all carried IDs to banked, score += count, emit one deposit.
 *  7. tick += 1. When tick reaches durationTicks: finished = true, emit
 *     finished. stepGame on a finished game does nothing and returns [].
 *
 * Squared distances use exact integer arithmetic on world units.
 */

export type BridgeState = 'CLOSED' | 'BUILDING' | 'OPEN';

export type BuildFailReason =
  /** No closed bridge anchor within activation distance. */
  | 'MOVE_CLOSER'
  /** The nearest eligible bridge costs more than the carried logs. */
  | 'NEED_LOGS';

/** Dynamic, serializable state. Its canonical JSON is what gets hashed. */
export type GameState = {
  rulesVersion: RulesVersion;
  contentHash: string;
  /** Ticks already simulated, 0..durationTicks. */
  tick: number;
  finished: boolean;
  playerX: number;
  playerY: number;
  /** Direction held for the current sample (0-255, or 256 idle). */
  direction: number;
  /** Last non-idle direction, for presentation; starts at 64 (south). */
  facing: number;
  /** Remaining map logs, ascending ID order. */
  worldLogs: string[];
  /** Carried logs in pickup order; spending removes from the end. */
  carried: string[];
  banked: string[];
  spent: string[];
  bridges: Record<string, BridgeState>;
  construction: { bridgeId: string; ticksLeft: number } | null;
  score: number;
  metrics: {
    pickups: number;
    deposits: number;
    bestHaul: number;
    bridgesBuilt: number;
    buildsStarted: number;
    firstDepositTick: number | null;
  };
};

/**
 * Data derived from a manifest when a game is created. Everything here is
 * fixed for the game's lifetime except `blocked`, which belongs to this game
 * alone (cloneGame copies it) and flips to walkable as bridges open.
 */
export type GameContext = {
  manifest: DailyManifest;
  rules: Rules;
  /** Per tile: 1 if blocked right now (open bridges flip their cells to 0). */
  blocked: Uint8Array;
  /** Log ID -> position, for collection checks. */
  logPositions: ReadonlyMap<string, { x: number; y: number }>;
};

export type Game = { context: GameContext; state: GameState };

/** One quantized control sample (identical to the API's InputFrame). */
export type InputSample = { sample: number; direction: number; build: boolean };

export type GameEvent =
  | { type: 'pickup'; tick: number; logId: string; carried: number }
  | { type: 'capacityReached'; tick: number }
  | { type: 'deposit'; tick: number; count: number; score: number }
  | { type: 'buildStart'; tick: number; bridgeId: string; cost: number }
  | { type: 'buildFail'; tick: number; reason: BuildFailReason; bridgeId: string | null; need: number }
  | { type: 'bridgeOpen'; tick: number; bridgeId: string }
  | { type: 'finished'; tick: number; score: number };

export type RunSummary = {
  rulesVersion: RulesVersion;
  contentHash: string;
  ticks: number;
  score: number;
  bestHaul: number;
  bridgesBuilt: number;
  spentLogs: number;
  deposits: number;
  pickups: number;
  firstDepositTick: number | null;
  finalStateHash: string;
};

export type ReplayResult =
  | { ok: true; summary: RunSummary; state: GameState }
  | { ok: false; reason: 'INPUT_INVALID' | 'VERSION_MISMATCH'; message: string };

/** The engine's public surface; src/shared/game exports exactly these. */
export interface EngineApi {
  /** Fresh game at tick 0. Throws on an unsupported rules version. */
  createGame(manifest: DailyManifest): Game;
  /**
   * Advances exactly one tick in place and returns that tick's events.
   * `sample` is read only on ticks divisible by ticksPerSample and must be
   * the sample with index tick / ticksPerSample; pass null otherwise.
   */
  stepGame(game: Game, sample: InputSample | null): GameEvent[];
  /** Runs all durationTicks with exactly inputSamples ordered samples. */
  replayRun(manifest: DailyManifest, frames: readonly InputSample[]): ReplayResult;
  summarizeRun(game: Game): RunSummary;
  /** SHA-256 hex of the canonical JSON of the GameState. */
  hashGameState(state: GameState): string;
}
