import type { BridgeState, BuildFailReason, InputSample } from './engine.ts';
import type { DailyManifest } from './manifest.ts';
import { KEY_PREFIX } from './storage.ts';
import type { DayKey } from './time.ts';

/**
 * Live multiplayer (contract C7, D-037). The daily challenge is played in
 * shared live matches: up to 8 beavers on the day's map at once, starting on
 * the clock every minute. Players exchange only input samples; every client
 * and the server run the same deterministic multi-beaver simulation, so the
 * server's replay of the stored inputs is the authority for every score.
 * Solo practice (bb-rules-1) is unchanged.
 */

export const RULES_LIVE = 'bb-live-1' as const;
export type LiveRulesVersion = typeof RULES_LIVE;

export const LIVE_RULES = {
  version: RULES_LIVE,
  maxPlayers: 8,
  /** Logged-out guests a room may hold (D-046), so guests can never fill it. */
  maxGuests: 4,
  /** A match starts at every multiple of this on the UTC clock. */
  roundCadenceMs: 60_000,
  /** Joining a round closes this long before it starts. */
  joinCloseMs: 3_000,
  /** Clients batch their samples into one request this often. */
  inputBatchMs: 200,
  /**
   * Sample k of a match is accepted until roundStart + k*100 ms + this.
   * A sample still missing at sampleFinalAt (deadline + commitMarginMs) is
   * final: the beaver repeats its previous direction and does not build.
   */
  inputGraceMs: 2_000,
  /**
   * A sample is final this long after its deadline (D-042): an accepted
   * write can still be landing just after the deadline, so nothing may treat
   * a sample as missing until sampleFinalAt. The server drops a write whose
   * commit would start later than half this margin after the deadline.
   */
  commitMarginMs: 1_000,
  /** Results are computed this long after the finish, once every sample is final (D-042). */
  resultDelayMs: 3_200,
  /** Logs knocked loose from each carrying beaver in a bump. */
  bumpScatter: 3,
  /** Ticks after a bump during which neither beaver can bump again. */
  bumpCooldownTicks: 30,
  /** No bumps while either beaver is within this distance of the lodge (squared check). */
  lodgeSafeRadius: 2048,
  /** A scattered log cannot be picked up for this many ticks. */
  scatterLockTicks: 9,
  /** Scattered logs land at least this far from the bump point (beyond pickup range). */
  scatterMinDistance: 1024,
  /** Physical separation impulse applied along the collision axis to each non-building beaver. */
  bumpKnockback: 256,
} as const;

// ---------------------------------------------------------------- engine

/**
 * Per-tick order (tick t), extending bb-rules-1 (see contracts/engine.ts):
 *  1. If t % 3 === 0, read each slot's sample t/3. A null sample repeats
 *     that slot's previous direction with no build.
 *  2. Priority order P(t) = slots 0..n-1 rotated by floor(t/3) % n.
 *     In P(t) order: construction or movement, exactly as solo. Beavers do
 *     not block each other.
 *  3. Bumps: for every pair a<b whose collision boxes overlap, where both
 *     have bumpCooldown 0 and neither is within lodgeSafeRadius of the
 *     lodge: non-building beavers receive an equal terrain-safe knockback
 *     along the separation axis, and each carrying beaver drops up to
 *     bumpScatter logs from the back of its train. They fan outward along
 *     that beaver's recoil direction to legal positions (>= scatterMinDistance
 *     away, on walkable tiles, outside the bank zone) and are locked for
 *     scatterLockTicks. Both get bumpCooldown = bumpCooldownTicks.
 *     Cooldowns of all beavers then decrease by one.
 *  4. Collect in P(t) order, ascending log ID, skipping locked logs.
 *  5. Builds in P(t) order on shared bridges (one builder per bridge).
 *  6. Deposits for every beaver into its own score.
 *  7. tick += 1; finished at 1,800.
 * Spawn: slot s starts at the s-th legal spawn point found by a fixed
 * spiral search from the manifest's playerStart, at least one tile apart.
 */
export type LiveLog = { id: string; x: number; y: number; lockedUntil: number };

export type LiveBeaverState = {
  slot: number;
  playerX: number;
  playerY: number;
  direction: number;
  facing: number;
  carried: string[];
  banked: string[];
  score: number;
  construction: { bridgeId: string; ticksLeft: number } | null;
  bumpCooldown: number;
  metrics: {
    pickups: number;
    deposits: number;
    bestHaul: number;
    bridgesBuilt: number;
    bumps: number;
    logsLost: number;
    firstDepositTick: number | null;
  };
};

export type LiveGameState = {
  rulesVersion: LiveRulesVersion;
  contentHash: string;
  tick: number;
  finished: boolean;
  beavers: LiveBeaverState[];
  /** Logs on the ground, ascending ID, with current positions. */
  worldLogs: LiveLog[];
  spent: string[];
  bridges: Record<string, BridgeState>;
  /** Slot that built each opened or building bridge. */
  bridgeBuilders: Record<string, number>;
};

export type LiveGame = { manifest: DailyManifest; players: number; state: LiveGameState; blocked: Uint8Array };

export type LiveBuildFailReason = BuildFailReason | 'TAKEN';

export type LiveEvent =
  | { type: 'pickup'; tick: number; slot: number; logId: string; carried: number }
  | { type: 'capacityReached'; tick: number; slot: number }
  | { type: 'deposit'; tick: number; slot: number; count: number; score: number }
  | { type: 'buildStart'; tick: number; slot: number; bridgeId: string; cost: number }
  /** TAKEN (live only): another beaver is already building this bridge (D-040). */
  | { type: 'buildFail'; tick: number; slot: number; reason: LiveBuildFailReason; bridgeId: string | null; need: number }
  | { type: 'bridgeOpen'; tick: number; slot: number; bridgeId: string }
  | { type: 'bump'; tick: number; slots: [number, number]; x: number; y: number }
  | { type: 'scatter'; tick: number; slot: number; logs: { id: string; x: number; y: number }[] }
  | { type: 'finished'; tick: number; scores: number[] };

export type LiveSlotSummary = {
  slot: number;
  score: number;
  bestHaul: number;
  deposits: number;
  bridgesBuilt: number;
  bumps: number;
  logsLost: number;
  firstDepositTick: number | null;
};

export type LiveReplayResult =
  | { ok: true; summaries: LiveSlotSummary[]; finalStateHash: string; state: LiveGameState }
  | { ok: false; reason: 'INPUT_INVALID' | 'VERSION_MISMATCH'; message: string };

/** src/shared/game/live exports exactly these. */
export interface LiveEngineApi {
  createLiveGame(manifest: DailyManifest, players: number): LiveGame;
  /** One tick for every slot; samples[slot] is read only on sample ticks (null = repeat). */
  stepLiveGame(game: LiveGame, samples: readonly (InputSample | null)[]): LiveEvent[];
  /** frames[slot][sample]: exactly 600 entries per slot, null where no input arrived. */
  replayLiveMatch(manifest: DailyManifest, frames: readonly (readonly (InputSample | null)[])[]): LiveReplayResult;
  hashLiveState(state: LiveGameState): string;
}

// ---------------------------------------------------------------- API

export type LiveMatchPhase = 'LOBBY' | 'RUNNING' | 'FINISHED';

export type LivePlayer = { slot: number; displayName: string; isMe: boolean };

export type LiveMatchTiming = {
  matchId: string;
  dayKey: DayKey;
  /** ISO instants. The round starts (tick 0) at startAt. */
  joinClosesAt: string;
  startAt: string;
  finishAt: string;
  resultAt: string;
  serverNow: string;
};

/**
 * POST /api/live/join (signed in, or a logged-out guest with a loid; body {})
 * — joins the next round, or returns the current one.
 */
export type LiveJoinResponse = LiveMatchTiming & {
  slot: number;
  channel: string;
  contentHash: string;
  rulesVersion: LiveRulesVersion;
  players: LivePlayer[];
  /** A logged-out guest's seat (D-046): raced and scored, never ranked. */
  guest: boolean;
};

/** POST /api/live/leave { matchId } — only before the round starts. */
export type LiveLeaveRequest = { matchId: string };
export type LiveLeaveResponse = { matchId: string; left: true };

/**
 * POST /api/live/inputs. directions[i] is sample from+i (0..256);
 * builds lists the sample indexes (within the batch range) with a build press.
 */
export type LiveInputBatch = { matchId: string; from: number; directions: number[]; builds: number[] };
export type LiveInputAck = { accepted: number[]; late: number[]; serverNow: string };

/** GET /api/live/match/:matchId?since=N — recovery when realtime messages are missed. */
export type LiveMatchSnapshot = LiveMatchTiming & {
  phase: LiveMatchPhase;
  players: LivePlayer[];
  /** inputs[slot]: { from, directions, builds } for samples >= since that the server holds. */
  inputs: { slot: number; from: number; directions: (number | null)[]; builds: number[] }[];
  /** Highest sample index whose deadline has passed (final everywhere). */
  confirmedThrough: number;
};

/** Messages on realtime channel LiveJoinResponse.channel. */
export type LiveRealtimeMessage =
  | { t: 'inputs'; slot: number; from: number; d: number[]; b: number[] }
  | { t: 'roster'; players: { slot: number; displayName: string }[] }
  | { t: 'result'; matchId: string };

export type LiveStanding = LiveSlotSummary & { displayName: string; place: number };

/** POST /api/live/result { matchId } — computes once after resultAt, then returns the stored result. */
export type LiveResultResponse = {
  matchId: string;
  dayKey: DayKey;
  standings: LiveStanding[];
  finalStateHash: string;
  me: {
    slot: number;
    score: number;
    personalBest: number;
    improved: boolean;
    dailyRank: number | null;
    participants: number;
    /** A guest seat (D-046): personalBest is this match's score, never improved, no daily rank. */
    guest: boolean;
  } | null;
};

// ---------------------------------------------------------------- storage

export const LiveKeys = {
  /** JSON LiveMatchRecord. */
  match: (matchId: string) => `${KEY_PREFIX}live:match:${matchId}`,
  /** Hash: String(sample) -> "direction" or "direction!" (build), one per slot. */
  inputs: (matchId: string, slot: number) => `${KEY_PREFIX}live:in:${matchId}:${slot}`,
  /** Sorted set of match IDs for a round start (score = room index). */
  round: (roundStartMs: number) => `${KEY_PREFIX}live:round:${roundStartMs}`,
  /** String: the caller's current or next match ID. Keyed by seat ID: a user ID, or a guest's `guest:<hash>` (D-046). */
  current: (userId: string) => `${KEY_PREFIX}live:user:${userId}`,
  /** JSON LiveResultResponse without `me`, written once. */
  result: (matchId: string) => `${KEY_PREFIX}live:result:${matchId}`,
  /** Sorted set: match IDs the user held a seat in (score = round start), for data deletion. Same TTL as the newest match. */
  userMatches: (userId: string) => `${KEY_PREFIX}live:seats:${userId}`,
} as const;

export type LiveMatchRecord = {
  matchId: string;
  dayKey: DayKey;
  challengeId: string;
  contentHash: string;
  rulesVersion: LiveRulesVersion;
  roundStartMs: number;
  roomIndex: number;
  /**
   * slot index = position; seat ID and display name at join time. The seat
   * ID is the user ID, a guest's `guest:` + 16 hex characters of SHA-256 over
   * the loid (D-046), or a deleted player's tombstone (D-028).
   */
  slots: { userId: string; displayName: string; joinedAt: number }[];
};

/** Records expire this long after the match finishes (the result stays on the best record). */
export const LIVE_RETENTION_MS = 2 * 86_400_000;

/**
 * Realtime channel for a match. Devvit's connectRealtime accepts only
 * letters, digits and underscores (anything else throws), so every other
 * character becomes an underscore. Server send and client connect must
 * both use this helper.
 */
export const liveChannel = (matchId: string): string => `bb_live_${matchId.replace(/[^a-zA-Z0-9_]/g, '_')}`;

/** The next round start at or after `nowMs + joinCloseMs`, on the cadence. */
export const nextRoundStart = (nowMs: number): number => {
  const cadence = LIVE_RULES.roundCadenceMs;
  return Math.ceil((nowMs + LIVE_RULES.joinCloseMs) / cadence) * cadence;
};

/** Deadline for sample k of a match starting at startMs. */
export const sampleDeadline = (startMs: number, sample: number): number =>
  startMs + sample * 100 + LIVE_RULES.inputGraceMs;

/**
 * When sample k is final everywhere (D-042): its deadline plus the commit
 * margin. Only after this may a device or the server treat a missing
 * sample as "no input".
 */
export const sampleFinalAt = (startMs: number, sample: number): number =>
  sampleDeadline(startMs, sample) + LIVE_RULES.commitMarginMs;
