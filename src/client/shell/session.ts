import type { BootstrapResponse, InputFrame, RunStartResponse, StreakView, VerifiedReceipt } from '../../shared/contracts/api.ts';
import type { RunSummary } from '../../shared/contracts/engine.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import type { InputController } from '../input/controller.ts';
import type { ApiClient, ApiRequestError } from './api.ts';
import type { ServerClock } from './clock.ts';
import type { PlayMode } from './format.ts';
import type { SettingsStore } from './settings.ts';

/**
 * Mount interfaces between the shell (A20) and the screens other work
 * orders fill in: the Phaser game (A21) and results/leaderboard (A60).
 *
 *   Starting  -> loadGameModule(), module.prepare?(manifest), ranked: POST /api/runs/start
 *   Countdown -> mountGame(container, session, hooks) shows the map; countdown overlays it
 *   Playing   -> handle.start(); the game samples session.input at 10 Hz and
 *                calls hooks.onFinish(result) once with the transcript
 *   Results*  -> mountResults(container, model, actions)
 *   Leaderboard -> mountLeaderboard(container, context, actions)
 *
 * The shell owns the screen machine, layout, input wiring and HUD text; the
 * game owns rendering and the engine binding; neither changes the other's DOM.
 */

export type { PlayMode };

/** One round, as handed to the game. Instants are server-clock epoch ms. */
export type GameSession = {
  /** Local identifier for this attempt (not the server run ID). */
  id: string;
  mode: PlayMode;
  manifest: DailyManifest;
  /** Ranked only: the server-issued run; timing comes from it. */
  run: RunStartResponse | null;
  /** When simulation tick 0 begins (ranked: run.startAt). */
  startAtMs: number;
  /** When the 60 s round ends (ranked: run.finishAt). */
  finishAtMs: number;
  /** Ranked: the server's submit-by instant. Practice: null. */
  submitByMs: number | null;
  clock: ServerClock;
  input: InputController;
  settings: SettingsStore;
};

/** What a finished (or, in practice, abandoned) round hands back. */
export type LocalRunResult = {
  session: GameSession;
  /** Ranked: exactly 600 frames, sample 0..599. Practice may end early with fewer. */
  frames: InputFrame[];
  /** The shared engine's summary of the run, when the game computed one. */
  summary: RunSummary | null;
  endedEarly: boolean;
};

/** The HUD text the game keeps current; rendered by the shell as accessible DOM. */
export type HudState = {
  score: number;
  carried: number;
  capacity: number;
  timeLeftMs: number;
  /** Near the end with logs still carried. */
  returnHome: boolean;
};

/** What the toast over the field shows for an announcement: an icon and a word or two. */
export type HudToast = { icon: 'lodge' | 'log' | 'bridge' | 'hammer' | 'users' | 'bump'; text: string };

export type HudController = {
  update(patch: Partial<HudState>): void;
  /**
   * A short polite announcement (deposit, full train, build failure reason).
   * `toast` is what the field shows instead of the sentence; `null` keeps it
   * for screen readers only (the scene already shows it, like a deposit's +N).
   */
  announce(text: string, toast?: HudToast | null): void;
};

export type GameHooks = {
  hud: HudController;
  /** Call exactly once when the round ends. */
  onFinish(result: LocalRunResult): void;
  /** A fatal render or asset failure; the shell shows a recoverable error. */
  onError(error: unknown): void;
};

export type GameHandle = {
  /** The countdown finished: begin the round (aligned to session.startAtMs). */
  start(): void;
  /** Practice only: end the round now (the shell offers an End button). */
  end?(): void;
  /** Practice only: pause or resume; returns whether the round is now paused. */
  setPaused?(paused: boolean): boolean;
  /**
   * The playfield changed size; `size` is its width in CSS px. It is square,
   * or longer along the free axis when the camera follows the beaver (D-039),
   * so the game re-measures both sides itself. Never restarts anything.
   */
  resize?(size: number): void;
  destroy(): void;
};

export type MountGame = (container: HTMLElement, session: GameSession, hooks: GameHooks) => GameHandle;

/** What src/client/game exports (A21). `prepare` preloads assets before the countdown. */
export type GameModule = {
  prepare?(manifest: DailyManifest): Promise<void>;
  mountGame: MountGame;
  prepareLive?(manifest: DailyManifest, slots: readonly number[]): Promise<void>;
};

// ---------------------------------------------------------------- results (A60)

/** Why a ranked round stayed a local result (D-027 maps the server errors). */
export type UnrankedReason = 'expired' | 'void' | 'rejected' | 'unavailable';

export type ResultsModel =
  | { screen: 'ResultsLocal'; result: LocalRunResult }
  | { screen: 'Submitting'; result: LocalRunResult; attempt: number }
  | { screen: 'SubmissionRetry'; result: LocalRunResult; error: ApiRequestError; attempt: number; autoRetryAtMs: number | null }
  | { screen: 'ResultsVerified'; result: LocalRunResult; receipt: VerifiedReceipt }
  | { screen: 'ResultsUnranked'; result: LocalRunResult; reason: UnrankedReason; message: string };

/** Standing after a verified run, read back from bootstrap (rank is never a percentile). */
export type Standing = { rank: number | null; participants: number; best: number | null; streak: StreakView | null };

export type ResultsActions = {
  /** SubmissionRetry: try the same submission again now. */
  retry(): void;
  /** Verified results: another ranked attempt (via Launch). */
  playRanked(): void;
  /** Re-reads bootstrap for rank, participants and streak. */
  standing(): Promise<Standing | null>;
  /** Back to the launch screen. */
  toLaunch(): void;
  /** Practice results: start another practice round (via Launch). */
  playAgain(): void;
  /** Verified results: open the leaderboard. */
  toLeaderboard(): void;
  /** Verified results: share directly to the Reddit daily post thread. */
  share?(challengeId: string, dayKey: string): Promise<{ posted: boolean }>;
};

export type ResultsContext = {
  boot: BootstrapResponse | null;
  reducedMotion: () => boolean;
};

export type MountResults = (
  container: HTMLElement,
  model: ResultsModel,
  actions: ResultsActions,
  context: ResultsContext
) => { destroy(): void };

export type LeaderboardContext = { api: ApiClient; boot: BootstrapResponse | null; clock: ServerClock };
export type LeaderboardActions = {
  back(): void;
  /** Practice an archived day's own challenge (D06). */
  practice(manifest: DailyManifest, label: string): void;
  signIn(): void;
};
export type MountLeaderboard = (
  container: HTMLElement,
  context: LeaderboardContext,
  actions: LeaderboardActions,
  initialTab?: 'today' | 'archive'
) => { destroy(): void };
