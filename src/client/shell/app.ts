import type { BootstrapResponse, RunStartResponse, VerifiedReceipt } from '../../shared/contracts/api.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { PROCESSING_DEADLINE_MS, RUN_MS, START_DELAY_MS, parseIso } from '../../shared/contracts/time.ts';
import { unlockAudio } from '../game/audio.ts';
import { TRAINING_RIVER } from '../game/trainingRiver.ts';
import { moderatorEntry } from '../moderator/entry.ts';
import { InputController } from '../input/controller.ts';
import { LiveFlow } from '../live/flow.ts';
import { harnessParam } from './debug.ts';
import { ApiRequestError, createApiClient, isApiRequestError, type ApiClient } from './api.ts';
import { ServerClock } from './clock.ts';
import { chip } from './chips.ts';
import { detectTouch, modeBadge } from './controls.ts';
import { currentEnv, deviceClass } from './device.ts';
import { h, icon } from './dom.ts';
import {
  describeAssetError,
  describeBootError,
  describeStartError,
  describeUnavailable,
  submissionOutcome,
  type ErrorInfo,
} from './errors.ts';
import { formatDay, guestRace, type PlayMode } from './format.ts';
import { loadGameModule } from './game-loader.ts';
import { releasePreviewArt } from './map-preview.ts';
import { ScreenMachine, type Screen, type ScreenChange } from './machine.ts';
import { loadPending, pendingDeadline, pendingFrames, recoverable, removePending, savePending, type PendingRun } from './pending.ts';
import { createPlayStage, type PlayStage } from './play-layout.ts';
import { openPrivacyDialog } from './privacy.ts';
import { promptSignIn } from './platform.ts';
import type {
  GameHandle,
  GameModule,
  GameSession,
  LocalRunResult,
  MountLeaderboard,
  MountResults,
  ResultsModel,
  UnrankedReason,
} from './session.ts';
import { applySettingsToDocument, createSettingsStore, type SettingsStore } from './settings.ts';
import { takeRoute, type LaunchRoute } from './storage.ts';
import { createTopBar, type TopBar } from './topbar.ts';
import { helpView } from './views/help.ts';
import { launchView } from './views/launch.ts';
import { dropIn } from './motion.ts';
import { mountLeaderboard } from './views/leaderboard.ts';
import { mountResults } from './views/results.ts';
import { findBootScene, loadingView, type LoadingView } from './views/loading.ts';
import { errorView } from './views/simple.ts';
import type { View } from './views/view.ts';

/** What each screen renders from. */
export type ShellPayloads = {
  Loading: { retryMode: PlayMode | null };
  Launch: { boot: BootstrapResponse };
  Help: { firstTime: boolean };
  Starting: { mode: PlayMode };
  Countdown: { session: GameSession };
  Playing: { session: GameSession };
  ResultsLocal: { result: LocalRunResult };
  Submitting: { result: LocalRunResult; attempt: number };
  SubmissionRetry: { result: LocalRunResult; error: ApiRequestError; attempt: number; autoRetryAtMs: number | null };
  ResultsVerified: { result: LocalRunResult; receipt: VerifiedReceipt };
  ResultsUnranked: { result: LocalRunResult; reason: UnrankedReason; message: string };
  Leaderboard: { from: 'launch' | 'results' };
  RecoverableError: ErrorInfo & { retryMode: PlayMode | null };
  // Live daily (D-037): the match itself lives in LiveFlow.
  Lobby: Record<string, never>;
  LivePlaying: { matchId: string };
  LiveResults: { matchId: string };
};

const LIVE: ReadonlySet<Screen> = new Set(['Lobby', 'LivePlaying', 'LiveResults']);

export type ShellOptions = {
  api?: ApiClient;
  clock?: ServerClock;
  settings?: SettingsStore;
  loadGame?: () => Promise<GameModule>;
  mountResults?: MountResults;
  mountLeaderboard?: MountLeaderboard;
  route?: LaunchRoute;
};

type Prepared = { session: GameSession; stage: PlayStage; handle: GameHandle };

/**
 * How long the first load may wait, after bootstrap, for the game chunk and
 * today's textures before showing Launch anyway (Starting then finishes them).
 * Kept short so a slow Phaser download never pushes a usable Launch past the
 * spec's 3 s cold target (D-041); on a normal connection everything is ready
 * well inside it.
 */
const GAME_WAIT_MS = 750;

const RESULT_SCREENS: ReadonlySet<Screen> = new Set(['ResultsLocal', 'Submitting', 'SubmissionRetry', 'ResultsVerified', 'ResultsUnranked']);

/**
 * The expanded view. One ScreenMachine decides what shows; this class
 * renders each screen and runs the async work between them. Every
 * transition after an await uses `tryGo` and a token, so a late response
 * can never drag the player back to a screen they already left.
 */
export class ShellApp {
  readonly machine: ScreenMachine<ShellPayloads>;
  readonly api: ApiClient;
  readonly clock: ServerClock;
  readonly settings: SettingsStore;
  private readonly root: HTMLElement;
  private readonly main: HTMLElement;
  private readonly topbar: TopBar;
  private readonly loadGame: () => Promise<GameModule>;
  private readonly mountResultsImpl: MountResults;
  private readonly mountLeaderboardImpl: MountLeaderboard;
  private route: LaunchRoute;
  private boot: BootstrapResponse | null = null;
  private view: { destroy?(): void } | null = null;
  private prepared: Prepared | null = null;
  /** game.html's first-paint loading scene, until the first load takes it over. */
  private bootScene: HTMLElement | null;
  /** The loading card on screen (Loading or Starting), for its progress steps. */
  private loading: LoadingView | null = null;
  /** The game module, downloading from the first load on (null again after a failure). */
  private warm: Promise<GameModule> | null = null;
  private token = 0;
  private timers: number[] = [];
  /** A practice round of another day's challenge (archive, practice alternative). */
  private practiceOf: { manifest: DailyManifest; label: string } | null = null;
  /** The last practice river played, so "Practice again" replays the same map. */
  private lastPractice: { manifest: DailyManifest; label: string } | null = null;
  /** Launch-screen notice about a ranked run recovered from this device. */
  private readonly notice = h('div', { class: 'launch-notice', role: 'status', hidden: true });
  private recovering = false;
  /** Today's ranked play: live rounds (D-037). */
  private readonly live: LiveFlow;

  constructor(root: HTMLElement, options: ShellOptions = {}) {
    this.root = root;
    this.api = options.api ?? createApiClient();
    this.clock = options.clock ?? new ServerClock();
    this.settings = options.settings ?? createSettingsStore();
    this.loadGame = options.loadGame ?? loadGameModule;
    this.mountResultsImpl = options.mountResults ?? mountResults;
    this.mountLeaderboardImpl = options.mountLeaderboard ?? mountLeaderboard;
    this.route = options.route ?? takeRoute(Date.now());
    applySettingsToDocument(this.settings);
    this.machine = new ScreenMachine<ShellPayloads>({ retryMode: null });
    this.topbar = createTopBar(this.settings, {
      onHelp: () => this.openHelp(false),
      canHelp: () => this.machine.can('Help'),
      onPrivacy: () =>
        openPrivacyDialog({
          api: this.api,
          signedIn: () => this.boot?.player.signedIn === true,
          signIn: () => promptSignIn(),
          onDeleted: () => {
            for (const run of loadPending()) removePending(run.runId);
          },
        }),
    });
    this.main = h('main', { class: 'stage', id: 'bb-main', attrs: { tabindex: '-1' } });
    root.classList.add('shell');
    // game.html's loading scene stays exactly where it is (its beaver keeps walking); the chrome goes in beside it.
    this.bootScene = findBootScene(root);
    for (const node of [...root.childNodes]) if (node !== this.bootScene) node.remove();
    root.append(this.topbar.el, this.main);
    root.classList.toggle('is-booting', this.bootScene !== null);
    this.live = new LiveFlow({
      main: this.main,
      api: this.api,
      clock: this.clock,
      settings: this.settings,
      manifest: () => this.boot?.challenge?.manifest ?? null,
      loadGame: this.loadGame,
      go: (screen, payload) =>
        screen === 'Launch'
          ? this.boot !== null && this.machine.tryGo('Launch', { boot: this.boot })
          : screen === 'Leaderboard'
            ? this.machine.tryGo('Leaderboard', { from: 'results' })
            : this.machine.tryGo(screen, (payload ?? {}) as ShellPayloads[typeof screen]),
      screen: () => this.machine.screen,
      soloRanked: () => {
        this.toLaunch();
        // A guest has no solo ranked run: the launch screen now offers practice (D-046).
        if (this.boot?.player.signedIn) this.later(() => this.play('ranked'));
      },
      signIn: () => promptSignIn(),
      guest: () => this.boot?.player.signedIn === false,
      fail: (error) => this.machine.tryGo('RecoverableError', { ...describeStartError(error), retryMode: 'ranked' }),
    });
    this.machine.subscribe((change) => this.render(change));
  }

  /** Renders Loading and fetches bootstrap. */
  start(): void {
    this.render({ from: null, to: 'Loading', payload: { retryMode: null } });
  }

  // ---------------------------------------------------------------- rendering

  private render(change: ScreenChange<ShellPayloads>): void {
    this.root.dataset.screen = change.to;
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers = [];
    this.view?.destroy?.();
    this.view = null;
    this.loading = null;
    if (change.to !== 'Countdown' && change.to !== 'Playing') this.teardownStage();
    if (!LIVE.has(change.to)) this.live.leftLiveScreens();

    switch (change.to) {
      case 'Loading': {
        const scene = this.bootScene;
        this.bootScene = null;
        const view = loadingView({ steps: ['join', 'game', 'paint'], scene });
        if (scene) {
          // Driven in place: nothing is re-inserted, so nothing flashes or restarts.
          this.main.replaceChildren();
          this.view = {
            destroy: () => {
              view.destroy?.();
              this.root.classList.remove('is-booting');
            },
          };
          this.main.focus({ preventScroll: true });
        } else {
          this.show(view);
        }
        this.loading = view;
        void this.load(change.payload.retryMode, view);
        return;
      }
      case 'Launch':
        this.boot = change.payload.boot;
        this.show(
          launchView(
            change.payload.boot,
            this.clock,
            {
              live: this.liveRanked,
              play: (mode) => this.play(mode),
              help: () => this.openHelp(false),
              leaderboard: () => this.machine.go('Leaderboard', { from: 'launch' }),
              signIn: () => promptSignIn(),
              practiceTraining: () => this.practiceTraining(),
              practiceAlternative: () => this.practiceAlternative(),
            },
            this.notice
          )
        );
        return;
      case 'Help':
        this.show(
          helpView({
            touch: detectTouch(this.settings.get().controls),
            pad: deviceClass(currentEnv()) !== 'desktop' && !detectTouch(this.settings.get().controls),
            firstTime: change.payload.firstTime,
            done: () => {
              this.settings.set({ helpSeen: true });
              if (this.boot) this.machine.go('Launch', { boot: this.boot });
            },
          })
        );
        return;
      case 'Starting': {
        const ranked = change.payload.mode === 'ranked';
        const view = loadingView({
          title: ranked ? 'Starting your ranked run…' : 'Getting the river ready…',
          steps: ranked ? ['game', 'paint', 'start'] : ['game', 'paint'],
        });
        view.step('game', 'active');
        this.show(view);
        this.loading = view;
        return;
      }
      case 'Countdown':
        this.enterCountdown(change.payload.session);
        return;
      case 'Playing':
        this.enterPlaying();
        return;
      case 'Lobby':
      case 'LivePlaying':
      case 'LiveResults':
        this.show(this.live.render(change.to));
        return;
      case 'Leaderboard':
        this.view = this.mountLeaderboardImpl(
          this.main,
          { api: this.api, boot: this.boot, clock: this.clock },
          {
            back: () => this.toLaunch(),
            practice: (manifest, label) => this.practiceOther(manifest, label),
            signIn: () => promptSignIn(),
          }
        );
        return;
      case 'RecoverableError': {
        const info = change.payload;
        this.show(
          errorView(
            info,
            {
              retry: () => this.machine.go('Loading', { retryMode: info.retryMode }),
              back: () => this.toLaunch(),
              signIn: () => promptSignIn(),
              practice: () => {
                this.toLaunch();
                this.later(() => this.play('practice'));
              },
              practiceAlternative: () => this.practiceAlternative(),
              practiceTraining: () => this.practiceTraining(),
            },
            this.boot?.challenge != null,
            // Moderators reach their tools from here too (the server re-checks authority).
            this.boot ? moderatorEntry(this.boot) : null
          )
        );
        return;
      }
      default:
        if (RESULT_SCREENS.has(change.to)) this.showResults({ screen: change.to, ...change.payload } as ResultsModel);
    }
  }

  /** Today's ranked play is a live race, unless this server has none (or the harness asks for the solo run). */
  private get liveRanked(): boolean {
    return !this.live.unavailable && harnessParam('ranked') !== 'solo';
  }

  private show(view: View): void {
    this.main.replaceChildren(view.el);
    this.view = view;
    (view.focus ?? this.main).focus({ preventScroll: true });
  }

  private later(task: () => void, ms = 0): void {
    this.timers.push(window.setTimeout(task, ms));
  }

  private toLaunch(): void {
    if (this.boot) this.machine.tryGo('Launch', { boot: this.boot });
  }

  private openHelp(firstTime: boolean): void {
    this.machine.tryGo('Help', { firstTime });
  }

  // ---------------------------------------------------------------- loading

  /** The game module, loaded once and shared by the first load and every Starting (retried after a failure). */
  private warmGame(): Promise<GameModule> {
    if (!this.warm) {
      const warm = this.loadGame();
      this.warm = warm;
      warm.catch(() => {
        if (this.warm === warm) this.warm = null;
      });
    }
    return this.warm;
  }

  private async load(retryMode: PlayMode | null, view: LoadingView): Promise<void> {
    const token = ++this.token;
    const startedAt = performance.now();
    const sentAt = startedAt;
    view.step('join', 'active');
    view.step('game', 'active');
    // The game chunk downloads alongside bootstrap, so Play can start at once.
    const game = this.warmGame().then((module) => {
      view.step('game', 'done');
      return module;
    });
    game.catch(() => undefined);
    let boot: BootstrapResponse;
    try {
      boot = await this.api.bootstrap();
    } catch (error) {
      if (token === this.token) this.machine.tryGo('RecoverableError', { ...describeBootError(error), retryMode });
      return;
    }
    if (token !== this.token) return;
    view.step('join', 'done');
    this.clock.sync(boot.serverNow, sentAt, performance.now());
    this.boot = boot;
    if (!boot.challenge) {
      // The feed card's "Practice" goes straight to the best practice river; otherwise explain and offer it.
      if (this.route === 'practice' && this.machine.tryGo('Launch', { boot })) {
        this.route = 'launch';
        this.later(() => void this.practiceBest());
        return;
      }
      this.machine.tryGo('RecoverableError', { ...describeUnavailable(boot), retryMode: null });
      return;
    }
    if (this.route !== 'leaderboard') await this.readyGame(game, boot.challenge.manifest, view, startedAt);
    if (token !== this.token) return;
    if (!this.machine.tryGo('Launch', { boot })) return;
    if (boot.player.signedIn) void this.recover(boot);
    const route = this.route;
    this.route = 'launch';
    this.later(() => {
      // Reopened during a live race this device joined: straight back in.
      if ((boot.player.signedIn || guestRace(boot)) && this.live.resumable()) this.live.join();
      else if (retryMode) this.play(retryMode);
      else if (route === 'leaderboard') this.machine.tryGo('Leaderboard', { from: 'launch' });
      else if (route === 'help' || !this.settings.get().helpSeen) this.openHelp(!this.settings.get().helpSeen);
    });
  }

  /**
   * Pre-paints today's textures once the game module is in, holding Loading
   * for at most GAME_WAIT_MS: a slow game chunk never keeps the player off
   * the launch screen, it only moves the wait to Starting.
   */
  private async readyGame(game: Promise<GameModule>, manifest: DailyManifest, view: LoadingView, startedAt: number): Promise<void> {
    const painted = game.then(async (module) => {
      view.step('paint', 'active');
      await module.prepare?.(manifest);
      view.step('paint', 'done');
    });
    await Promise.race([painted.catch(() => undefined), new Promise((resolve) => window.setTimeout(resolve, GAME_WAIT_MS))]);
    // A load the player watched ends on a full bar for a moment.
    if (view.complete && performance.now() - startedAt > 600) await new Promise((resolve) => window.setTimeout(resolve, 220));
  }

  // ---------------------------------------------------------------- starting a round

  private play(mode: PlayMode, other: { manifest: DailyManifest; label: string } | null = null): void {
    // Runs inside the Play click, the gesture browsers require before audio.
    if (this.settings.get().sound) unlockAudio();
    // A post without a playable daily still practices: on the bundled training river.
    const fallback = mode === 'practice' && !other && !this.boot?.challenge ? { manifest: TRAINING_RIVER, label: 'the training river' } : null;
    const chosen = other ?? fallback;
    const manifest = mode === 'practice' && chosen ? chosen.manifest : this.boot?.challenge?.manifest;
    // Today's ranked daily is live (D-037), unless this server has no live routes.
    if (mode === 'ranked' && manifest && this.liveRanked) {
      this.live.join();
      return;
    }
    if (!manifest || !this.machine.tryGo('Starting', { mode })) return;
    this.practiceOf = mode === 'practice' ? chosen : null;
    if (this.practiceOf) this.lastPractice = this.practiceOf;
    void this.prepare(mode, manifest, ++this.token);
  }

  /** The bundled training river: played on the device, never ranked or submitted. */
  private practiceTraining(): void {
    this.practiceOther(TRAINING_RIVER, 'the training river');
  }

  /** bootstrap.practiceAlternative (a real past day) via the archive route; false if it can't be opened. */
  private async practiceAlternative(): Promise<boolean> {
    const alternative = this.boot?.practiceAlternative;
    if (!alternative) return false;
    try {
      const day = await this.api.archiveChallenge(alternative.dayKey, { attempts: 2 });
      this.practiceOther(day.manifest, `${day.manifest.title} (Daily #${day.manifest.dailyNumber})`);
      return true;
    } catch {
      return false;
    }
  }

  /** A real past day when one is offered, otherwise (or if it fails) the training river. */
  private async practiceBest(): Promise<void> {
    if (!(await this.practiceAlternative())) this.practiceTraining();
  }

  /** Practice another day's own frozen challenge (D06): never ranked. */
  private practiceOther(manifest: DailyManifest, label: string): void {
    this.toLaunch();
    this.later(() => this.play('practice', { manifest, label }));
  }

  private async prepare(mode: PlayMode, manifest: DailyManifest, token: number): Promise<void> {
    const stillStarting = (): boolean => token === this.token && this.machine.screen === 'Starting';
    const view = this.loading;
    let module: GameModule;
    try {
      module = await this.warmGame();
      view?.step('game', 'done');
      view?.step('paint', 'active');
      await module.prepare?.(manifest);
      view?.step('paint', 'done');
    } catch {
      if (stillStarting()) this.machine.tryGo('RecoverableError', { ...describeAssetError(), retryMode: mode });
      return;
    }
    let run: RunStartResponse | null = null;
    if (mode === 'ranked') {
      try {
        view?.step('start', 'active');
        run = await this.startRanked(token);
        view?.step('start', 'done');
      } catch (error) {
        if (stillStarting()) this.machine.tryGo('RecoverableError', { ...describeStartError(error), retryMode: mode });
        return;
      }
    }
    if (!stillStarting()) return;
    const session = this.makeSession(mode, manifest, run);
    try {
      this.prepared = this.mountStage(session, module);
    } catch {
      this.teardownStage();
      this.machine.tryGo('RecoverableError', { ...describeAssetError(), retryMode: mode });
      return;
    }
    this.machine.go('Countdown', { session });
  }

  /**
   * Requests a ranked run. If its assigned start has already passed by the
   * time the response arrives, abandon it and ask once more rather than
   * shifting the start (BACKEND "Ranked session lifecycle" step 6).
   */
  private async startRanked(token: number): Promise<RunStartResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sentAt = performance.now();
      const run = await this.api.startRun();
      this.clock.sync(run.serverNow, sentAt, performance.now());
      const startAt = parseIso(run.startAt);
      if (startAt !== null && startAt - this.clock.now() > 400) return run;
      await this.api.abandonRun(run.runId, { attempts: 2 }).catch(() => undefined);
      if (token !== this.token) break;
    }
    throw new ApiRequestError('timeout', 'The ranked run could not start on time.');
  }

  private makeSession(mode: PlayMode, manifest: DailyManifest, run: RunStartResponse | null): GameSession {
    const now = this.clock.now();
    const startAtMs = (run && parseIso(run.startAt)) ?? now + START_DELAY_MS;
    const finishAtMs = (run && parseIso(run.finishAt)) ?? startAtMs + RUN_MS;
    return {
      id: `${mode}-${Math.floor(now).toString(36)}`,
      mode,
      manifest,
      run,
      startAtMs,
      finishAtMs,
      submitByMs: run ? parseIso(run.submitBy) : null,
      clock: this.clock,
      input: new InputController(),
      settings: this.settings,
    };
  }

  private mountStage(session: GameSession, module: GameModule): Prepared {
    let handle: GameHandle | null = null;
    const stage = createPlayStage({
      mode: session.mode,
      input: session.input,
      settings: this.settings,
      ...(session.mode === 'practice'
        ? { onEnd: () => handle?.end?.(), onPause: (paused: boolean) => handle?.setPaused?.(paused) ?? false }
        : {}),
      onResize: (size) => handle?.resize?.(size),
    });
    stage.hud.update({ timeLeftMs: session.finishAtMs - session.startAtMs });
    // The stage is mounted (off-screen until Countdown) so the game can measure it.
    this.main.append(stage.root);
    stage.root.hidden = true;
    let finished = false;
    handle = module.mountGame(stage.gameHost, session, {
      hud: stage.hud,
      onFinish: (result) => {
        if (finished) return;
        finished = true;
        session.input.setEnabled(false);
        window.setTimeout(() => this.machine.tryGo('ResultsLocal', { result }), 0);
      },
      onError: () => {
        if (finished) return;
        finished = true;
        session.input.setEnabled(false);
        window.setTimeout(() => this.machine.tryGo('ResultsLocal', { result: { session, frames: [], summary: null, endedEarly: true } }), 0);
      },
    });
    return { session, stage, handle };
  }

  private teardownStage(): void {
    if (!this.prepared) return;
    this.prepared.handle.destroy();
    this.prepared.stage.destroy();
    this.prepared = null;
  }

  // ---------------------------------------------------------------- countdown and play

  private enterCountdown(session: GameSession): void {
    const prepared = this.prepared;
    if (!prepared) return;
    releasePreviewArt();
    const { stage } = prepared;
    this.main.replaceChildren(stage.root);
    stage.root.hidden = false;
    const number = h('b', { class: 'countdown-number' });
    // The badge and a chip show the mode at a glance; the sentence is what a screen reader hears.
    const practiced = this.practiceOf?.label ?? null;
    const note = h(
      'p',
      { class: 'countdown-note' },
      h(
        'span',
        { class: 'countdown-chips', attrs: { 'aria-hidden': 'true' } },
        modeBadge(session.mode),
        session.mode === 'ranked'
          ? chip('lock', 'No pause', 'The clock won’t pause', 'wood')
          : practiced
            ? chip('leaf', practiced.replace(/^the /, '').replace(/^./, (c) => c.toUpperCase()), practiced, 'wood')
            : null
      ),
      h('span', {
        class: 'sr-only',
        text: session.mode === 'ranked' ? 'Ranked: the clock won’t pause.' : practiced ? `Practice: ${practiced}. Nothing is ranked.` : 'Practice: nothing is ranked.',
      })
    );
    const box = h('div', { class: 'countdown', role: 'timer', attrs: { 'aria-live': 'assertive' } }, number, note);
    stage.overlay.replaceChildren(box);
    stage.field.focus({ preventScroll: true });
    const tick = (): void => {
      const left = session.startAtMs - this.clock.now();
      if (left <= 0) {
        this.machine.tryGo('Playing', { session });
        return;
      }
      const shown = String(Math.ceil(left / 1000));
      if (number.textContent !== shown) {
        number.textContent = shown;
        number.dataset.tick = shown;
        dropIn(number);
      }
      this.later(tick, Math.min(100, left));
    };
    // First tick after this render returns: the machine refuses re-entrant transitions.
    this.later(tick);
  }

  private enterPlaying(): void {
    const prepared = this.prepared;
    if (!prepared) return;
    prepared.stage.overlay.replaceChildren();
    prepared.stage.field.focus({ preventScroll: true });
    prepared.handle.start();
  }

  // ---------------------------------------------------------------- results and submission

  private showResults(model: ResultsModel): void {
    this.view = this.mountResultsImpl(this.main, model, {
      retry: () => this.retrySubmit(),
      playRanked: () => {
        this.toLaunch();
        this.later(() => this.play('ranked'));
      },
      standing: async () => {
        try {
          const boot = await this.api.bootstrap({ attempts: 2 });
          this.boot = boot;
          return {
            rank: boot.player.rank,
            participants: boot.challenge?.competition.participants ?? 0,
            best: boot.player.best,
            streak: boot.player.streak,
          };
        } catch {
          return null;
        }
      },
      toLaunch: () => this.toLaunch(),
      playAgain: () => {
        const again = model.result.session.manifest !== this.boot?.challenge?.manifest ? this.lastPractice : null;
        this.toLaunch();
        this.later(() => this.play('practice', again));
      },
      toLeaderboard: () => this.machine.tryGo('Leaderboard', { from: 'results' }),
      share: (challengeId, dayKey) => this.api.share(challengeId, dayKey),
    }, { boot: this.boot, reducedMotion: () => this.settings.reducedMotion() });
    if (model.screen === 'ResultsLocal') {
      const { session, frames, endedEarly } = model.result;
      if (session.mode === 'ranked' && session.run && !endedEarly && frames.length === session.run.inputSamples) {
        // Kept on this device until the server settles it, so a reload can resubmit.
        savePending(
          {
            runId: session.run.runId,
            challengeId: session.run.challengeId,
            dayKey: session.manifest.dayKey,
            contentHash: session.run.contentHash,
            rulesVersion: session.run.rulesVersion,
            finishAt: session.run.finishAt,
            submitBy: session.run.submitBy,
            frames,
            summary: model.result.summary,
          },
          Date.now()
        );
        this.later(() => this.submit(model.result, 1), 400);
      }
    }
  }

  private retrySubmit(): void {
    const payload = this.machine.screen === 'SubmissionRetry' ? (this.machine.payload as ShellPayloads['SubmissionRetry']) : null;
    if (payload) this.submit(payload.result, payload.attempt + 1);
  }

  /**
   * Submits the exact transcript. Before a resubmission it asks for the
   * run's status, so a receipt whose response was lost is recovered rather
   * than sent again. Never restarts the round's clock.
   */
  private submit(result: LocalRunResult, attempt: number): void {
    const run = result.session.run;
    const submitBy = result.session.submitByMs;
    if (!run || submitBy === null || !this.machine.tryGo('Submitting', { result, attempt })) return;
    const token = ++this.token;
    const deadlineMs = submitBy + PROCESSING_DEADLINE_MS;
    const live = (): boolean => token === this.token && this.machine.screen === 'Submitting';
    void (async () => {
      try {
        if (attempt > 1) {
          const status = await this.api.runStatus(run.runId, { attempts: 2 }).catch(() => null);
          if (!live()) return;
          if (status?.state === 'ACCEPTED' && status.receipt) {
            this.verified(result, status.receipt);
            return;
          }
          if (status && (status.state === 'REJECTED' || status.state === 'EXPIRED' || status.state === 'ABANDONED')) {
            const reason: UnrankedReason = status.state === 'REJECTED' && status.error?.code !== 'RUN_EXPIRED' ? (status.error?.code === 'DAILY_CLOSED' ? 'void' : 'rejected') : 'expired';
            this.unranked(result, reason, status.error?.message ?? 'The server did not accept this run.', attempt);
            return;
          }
        }
        const receipt = await this.api.submitRun(
          { runId: run.runId, contentHash: run.contentHash, rulesVersion: run.rulesVersion, frames: result.frames },
          { deadline: this.clock.localAt(deadlineMs) }
        );
        if (live()) this.verified(result, receipt);
      } catch (thrown) {
        if (!live()) return;
        const error = isApiRequestError(thrown) ? thrown : new ApiRequestError('network', String(thrown));
        const outcome = submissionOutcome(error, this.clock.now(), deadlineMs);
        if (outcome.kind === 'unranked') {
          this.unranked(result, outcome.reason, outcome.message, attempt, error);
          return;
        }
        const autoRetryAtMs = attempt < 6 ? performance.now() + Math.min(8_000, 1_500 * attempt) : null;
        if (this.machine.tryGo('SubmissionRetry', { result, error, attempt, autoRetryAtMs }) && autoRetryAtMs !== null) {
          this.later(() => this.retrySubmit(), autoRetryAtMs - performance.now());
        }
      }
    })();
  }

  private verified(result: LocalRunResult, receipt: VerifiedReceipt): void {
    removePending(receipt.runId);
    if (this.boot) this.boot = { ...this.boot, player: { ...this.boot.player, best: receipt.personalBest } };
    this.machine.tryGo('ResultsVerified', { result, receipt });
  }

  /** The machine reaches ResultsUnranked only through SubmissionRetry (spec diagram). */
  private unranked(result: LocalRunResult, reason: UnrankedReason, message: string, attempt: number, error?: ApiRequestError): void {
    const cause = error ?? new ApiRequestError('api', message);
    if (result.session.run) removePending(result.session.run.runId);
    if (this.machine.screen === 'Submitting') this.machine.tryGo('SubmissionRetry', { result, error: cause, attempt, autoRetryAtMs: null });
    this.later(() => this.machine.tryGo('ResultsUnranked', { result, reason, message }));
  }

  // ---------------------------------------------------------------- recovery after a reload

  private setNotice(tone: 'pending' | 'verified' | 'unranked' | 'retry', text: string, action?: { label: string; run(): void }): void {
    this.notice.hidden = false;
    this.notice.dataset.tone = tone;
    const iconName = tone === 'verified' ? 'check' : tone === 'unranked' ? 'alert' : tone === 'retry' ? 'refresh' : 'clock';
    this.notice.replaceChildren(
      icon(iconName),
      h('span', { class: 'launch-notice-text', text }),
      ...(action ? [h('button', { class: 'btn btn-quiet', onClick: () => action.run() }, h('span', { text: action.label }))] : [])
    );
  }

  /**
   * Resubmits ranked transcripts saved on this device (BACKEND "Ranked
   * session lifecycle" 8). The server answers an already accepted run with
   * its stored receipt and a settled one with its stored error, so the
   * same exact samples are always safe to send again.
   */
  private async recover(boot: BootstrapResponse): Promise<void> {
    if (this.recovering) return;
    const { send: pending, drop } = recoverable(loadPending(), this.clock.now());
    for (const run of drop) removePending(run.runId);
    const active = boot.player.activeRun;
    if (pending.length === 0) {
      if (active && active.state === 'ISSUED' && (parseIso(active.finishAt) ?? 0) > this.clock.now()) {
        this.setNotice('pending', 'Your ranked round elsewhere is still running.');
      }
      return;
    }
    this.recovering = true;
    try {
      for (const run of pending) await this.recoverOne(run);
    } finally {
      this.recovering = false;
    }
  }

  private async recoverOne(run: PendingRun, attempt = 1): Promise<void> {
    const deadline = pendingDeadline(run);
    this.setNotice('pending', `Sending your saved run (${formatDay(run.dayKey)})…`);
    try {
      const receipt = await this.api.submitRun(
        { runId: run.runId, contentHash: run.contentHash, rulesVersion: run.rulesVersion, frames: pendingFrames(run) },
        { attempts: 4, deadline: this.clock.localAt(deadline) }
      );
      removePending(run.runId);
      if (this.boot && run.dayKey === this.boot.challenge?.manifest.dayKey) {
        this.boot = { ...this.boot, player: { ...this.boot.player, best: receipt.personalBest } };
      }
      this.setNotice('verified', `Saved run verified: ${receipt.score} ${receipt.score === 1 ? 'log' : 'logs'} banked.`, {
        label: 'Ranks',
        run: () => this.machine.tryGo('Leaderboard', { from: 'launch' }),
      });
    } catch (error) {
      const outcome = submissionOutcome(error, this.clock.now(), deadline);
      if (outcome.kind === 'unranked') {
        removePending(run.runId);
        this.setNotice('unranked', `Saved run not ranked: ${outcome.message}`);
        return;
      }
      this.setNotice('retry', 'Saved run not sent yet. Retrying soon.');
      if (attempt < 4) {
        await new Promise((resolve) => window.setTimeout(resolve, 3_000 * attempt));
        await this.recoverOne(run, attempt + 1);
      }
    }
  }
}
