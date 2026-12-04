/**
 * The expanded view's screen state machine (GAMEPLAY "Screen state
 * machine"). `SPEC_EDGES` is the spec diagram exactly. The diagram has no
 * way out of Help, Leaderboard, ResultsUnranked or RecoverableError, so
 * `RETURN_EDGES` adds the minimum "back" and "try again" exits, and
 * `LIVE_EDGES` the live daily's screens (D-037); nothing else is legal. A
 * transition not in those lists throws.
 */

export const SCREENS = [
  'Loading',
  'Launch',
  'Help',
  'Starting',
  'Countdown',
  'Playing',
  'ResultsLocal',
  'Submitting',
  'SubmissionRetry',
  'ResultsVerified',
  'ResultsUnranked',
  'Leaderboard',
  'RecoverableError',
  // Live daily (D-037).
  'Lobby',
  'LivePlaying',
  'LiveResults',
] as const;
export type Screen = (typeof SCREENS)[number];

export const INITIAL_SCREEN: Screen = 'Loading';

type Edges = Readonly<Partial<Record<Screen, readonly Screen[]>>>;

/** Every arrow in the spec's stateDiagram, nothing more. */
export const SPEC_EDGES: Edges = {
  Loading: ['Launch', 'RecoverableError'],
  Launch: ['Help', 'Starting', 'Leaderboard'],
  Starting: ['Countdown', 'RecoverableError'],
  Countdown: ['Playing'],
  Playing: ['ResultsLocal'],
  ResultsLocal: ['Submitting', 'Launch'],
  Submitting: ['ResultsVerified', 'SubmissionRetry'],
  SubmissionRetry: ['Submitting', 'ResultsUnranked'],
  ResultsVerified: ['Launch', 'Leaderboard'],
};

/** Exits the diagram leaves implicit (documented in the A20 report). */
export const RETURN_EDGES: Edges = {
  Help: ['Launch'],
  Leaderboard: ['Launch'],
  ResultsUnranked: ['Launch'],
  /** Retry reloads bootstrap; Back returns to a launch card that is already loaded. */
  RecoverableError: ['Loading', 'Launch'],
};

/**
 * The live daily (D-037): today's ranked play joins a live round. Leaving
 * the lobby, an unusable match and the results all return to Launch;
 * "Join next round" goes back to the lobby.
 */
export const LIVE_EDGES: Edges = {
  Launch: ['Lobby'],
  Lobby: ['Launch', 'LivePlaying', 'RecoverableError'],
  LivePlaying: ['LiveResults', 'Launch', 'RecoverableError'],
  LiveResults: ['Lobby', 'Launch', 'Leaderboard'],
};

const merge = (...tables: Edges[]): Readonly<Record<Screen, readonly Screen[]>> => {
  const out = Object.fromEntries(SCREENS.map((s) => [s, [] as Screen[]])) as Record<Screen, Screen[]>;
  for (const table of tables) {
    for (const [from, tos] of Object.entries(table) as [Screen, readonly Screen[]][]) out[from].push(...tos);
  }
  return out;
};

export const TRANSITIONS = merge(SPEC_EDGES, RETURN_EDGES, LIVE_EDGES);

export const isScreen = (value: unknown): value is Screen =>
  typeof value === 'string' && (SCREENS as readonly string[]).includes(value);

export const canTransition = (from: Screen, to: Screen): boolean => TRANSITIONS[from].includes(to);

export class IllegalTransition extends Error {
  readonly from: Screen;
  readonly to: Screen;
  constructor(from: Screen, to: Screen) {
    super(`Illegal screen transition ${from} -> ${to}`);
    this.name = 'IllegalTransition';
    this.from = from;
    this.to = to;
  }
}

export type ScreenChange<P extends Record<Screen, unknown>> = {
  [S in Screen]: { from: Screen | null; to: S; payload: P[S] };
}[Screen];

/**
 * A small typed controller. `P` maps each screen to the data it needs to
 * render, so `go('Playing', session)` type-checks the payload per screen.
 */
export class ScreenMachine<P extends Record<Screen, unknown>> {
  private current: ScreenChange<P>;
  private readonly listeners = new Set<(change: ScreenChange<P>) => void>();
  private readonly history: Screen[] = [];
  private transitioning = false;

  constructor(payload: P['Loading']) {
    this.current = { from: null, to: 'Loading', payload } as ScreenChange<P>;
    this.history.push('Loading');
  }

  get screen(): Screen {
    return this.current.to;
  }

  get payload(): P[Screen] {
    return this.current.payload;
  }

  /** Screens visited so far, oldest first (bounded; for diagnostics and tests). */
  get trail(): readonly Screen[] {
    return this.history;
  }

  can(to: Screen): boolean {
    return canTransition(this.current.to, to);
  }

  /** Moves to `to` or throws IllegalTransition. Listeners run synchronously. */
  go<S extends Screen>(to: S, payload: P[S]): void {
    const from = this.current.to;
    if (!canTransition(from, to)) throw new IllegalTransition(from, to);
    if (this.transitioning) throw new Error(`Re-entrant transition ${from} -> ${to}; defer it`);
    this.current = { from, to, payload } as ScreenChange<P>;
    this.history.push(to);
    if (this.history.length > 64) this.history.shift();
    this.transitioning = true;
    try {
      for (const listener of this.listeners) listener(this.current);
    } finally {
      this.transitioning = false;
    }
  }

  /** Like `go`, but returns false instead of throwing (for racing async callbacks). */
  tryGo<S extends Screen>(to: S, payload: P[S]): boolean {
    if (!this.can(to) || this.transitioning) return false;
    this.go(to, payload);
    return true;
  }

  subscribe(listener: (change: ScreenChange<P>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
