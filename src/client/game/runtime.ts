import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';
import type { GameEvent } from '../../shared/contracts/engine.ts';
import type { BuildHint } from '../input/controller.ts';
import type { GameHooks, GameSession } from '../shell/session.ts';
import { setSoundEnabled, sfx, unlockAudio } from './audio.ts';
import { HOARD_ROUTE, SHORTCUT_ROUTE, createAutopilot, createPlanAutopilot, type PlannedRoute } from './autopilot.ts';
import { RoundDriver, type ControlSource } from './driver.ts';
import { announcementFor, buildHintOf, hudStateOf, sameHint, toastFor } from './hud.ts';

/**
 * One round's logic outside the renderer: the driver, its input source, the
 * HUD and build button, sound cues, the hidden-page rules and the hand-off
 * of the finished transcript. The Phaser scene calls `frame(now)` once per
 * rendered frame and draws whatever state results; rendering never feeds
 * back into the simulation.
 */

export type FrameResult = { alpha: number; events: GameEvent[]; running: boolean };

type DebugGlobals = {
  __bbDebug?: boolean;
  __bbLastRun?: unknown;
  __bbRuntime?: GameRuntime;
  /** Set by the preview harness for `?autopilot=plan`. */
  __bbPlan?: PlannedRoute;
};

const debugGlobals = (): DebugGlobals => globalThis as unknown as DebugGlobals;

/** Harness-only switches (`?autopilot=1|hoard|plan`), ignored unless the harness set `__bbDebug`. */
export const debugParam = (name: string): string | null => {
  if (!debugGlobals().__bbDebug) return null;
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get(name);
  } catch {
    return null;
  }
};

export class GameRuntime {
  readonly driver: RoundDriver;
  readonly session: GameSession;
  readonly autopilot: boolean;
  private readonly hooks: GameHooks;
  private started = false;
  private reported = false;
  private hint: BuildHint = { kind: 'none' };
  private hudKey = '';
  private countdownShown = -1;
  private finalTick = -1;
  private readonly cleanups: (() => void)[] = [];
  private autoPaused = false;

  constructor(session: GameSession, hooks: GameHooks) {
    this.session = session;
    this.hooks = hooks;
    const pilot = debugParam('autopilot');
    this.autopilot = pilot === '1' || pilot === 'hoard' || pilot === 'plan';
    let driver: RoundDriver | null = null;
    const input: ControlSource =
      pilot === 'plan'
        ? createPlanAutopilot(session.manifest.contentHash, debugGlobals().__bbPlan)
        : this.autopilot
          ? createAutopilot(pilot === 'hoard' ? HOARD_ROUTE : SHORTCUT_ROUTE, () => (driver as RoundDriver).game)
          : () => session.input.sample();
    driver = new RoundDriver({ manifest: session.manifest, mode: session.mode, startAtMs: session.startAtMs, input });
    this.driver = driver;

    setSoundEnabled(session.settings.get().sound);
    this.cleanups.push(session.settings.subscribe((s) => setSoundEnabled(s.sound)));

    const unlock = (): void => unlockAudio();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    this.cleanups.push(() => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    });

    const onVisibility = (): void => this.visibility(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    this.cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));

    // rAF stops on hidden pages; this keeps a ranked round finishing on time
    // in the background (with neutral samples) so it can still be submitted.
    const background = window.setInterval(() => {
      if (document.hidden && this.started) this.frame(session.clock.now());
    }, 500);
    this.cleanups.push(() => window.clearInterval(background));

    this.hooks.hud.update(hudStateOf(this.driver.game, this.driver.timeLeftMs(session.clock.now())));
    if (debugGlobals().__bbDebug) debugGlobals().__bbRuntime = this;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** The countdown finished; input starts counting. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (!this.autopilot) this.session.input.setEnabled(true);
    sfx.countdown(0);
  }

  private visibility(hidden: boolean): void {
    const now = this.session.clock.now();
    if (this.session.mode === 'ranked') {
      if (hidden) this.driver.markHidden(now);
      else this.driver.markVisible(now);
      return;
    }
    // Practice simply pauses while hidden.
    if (hidden && this.started && this.driver.pause(now)) this.autoPaused = true;
    if (!hidden && this.autoPaused) {
      this.autoPaused = false;
      this.driver.resume(now);
    }
  }

  /** Practice only: returns whether the round is now paused. */
  setPaused(paused: boolean): boolean {
    const now = this.session.clock.now();
    if (paused) {
      if (this.driver.pause(now)) this.session.input.setEnabled(false);
    } else if (this.driver.resume(now)) {
      this.autoPaused = false;
      if (!this.autopilot) this.session.input.setEnabled(true);
    }
    return this.driver.paused;
  }

  /** Practice only: finish now with the samples so far. */
  end(): void {
    if (this.session.mode !== 'practice' || this.reported) return;
    this.driver.end();
    this.finish();
  }

  /** Live directional sample for immediate visual facing turn between 30 Hz ticks. */
  liveDirection(): number {
    return this.started && !this.autopilot && !this.driver.finished && !this.driver.paused ? this.session.input.currentDirection() : IDLE_DIRECTION;
  }

  /** Advance to `now`, update HUD, build button and sounds. Called every rendered frame. */
  frame(now: number): FrameResult {
    if (!this.started) {
      const left = Math.ceil((this.driver.startAtMs - now) / 1000);
      if (left >= 1 && left <= 3 && left !== this.countdownShown) {
        this.countdownShown = left;
        sfx.countdown(left);
      }
      return { alpha: 0, events: [], running: false };
    }
    const result = this.driver.advance(now);
    const quiet = document.hidden;
    for (const event of result.events) this.react(event, quiet);

    const hint = buildHintOf(this.driver.game);
    if (!sameHint(hint, this.hint)) {
      this.hint = hint;
      this.session.input.setBuildHint(hint);
    }
    const timeLeft = this.driver.timeLeftMs(now);
    const hud = hudStateOf(this.driver.game, timeLeft);
    const key = `${hud.score}|${hud.carried}|${Math.ceil(timeLeft / 1000)}|${hud.returnHome}`;
    if (key !== this.hudKey) {
      this.hudKey = key;
      this.hooks.hud.update(hud);
    }
    const seconds = Math.ceil(timeLeft / 1000);
    if (!this.driver.paused && seconds <= 5 && seconds >= 1 && seconds !== this.finalTick) {
      this.finalTick = seconds;
      if (!quiet) sfx.finalTick();
    }
    if (result.finished) this.finish();
    return { alpha: result.alpha, events: result.events, running: !this.driver.finished && !this.driver.paused };
  }

  private react(event: GameEvent, quiet: boolean): void {
    const text = announcementFor(event);
    if (text && !quiet) this.hooks.hud.announce(text, toastFor(event));
    if (quiet) return;
    switch (event.type) {
      case 'pickup':
        sfx.pickup(event.carried);
        break;
      case 'capacityReached':
        sfx.full();
        break;
      case 'deposit':
        sfx.deposit(event.count);
        break;
      case 'buildStart':
        sfx.build();
        break;
      case 'buildFail':
        sfx.buildFail();
        break;
      case 'bridgeOpen':
        sfx.bridgeOpen();
        break;
      case 'finished':
        break;
    }
  }

  private finish(): void {
    if (this.reported) return;
    this.reported = true;
    this.session.input.setEnabled(false);
    this.session.input.setBuildHint({ kind: 'none' });
    const frames = this.driver.frames.slice();
    const summary = this.driver.summary();
    const endedEarly = this.driver.wasEndedEarly;
    if (!document.hidden) sfx.finish();
    this.hooks.hud.update(hudStateOf(this.driver.game, 0));
    if (debugGlobals().__bbDebug) {
      debugGlobals().__bbLastRun = { frames, summary, endedEarly, mode: this.session.mode, contentHash: this.session.manifest.contentHash };
    }
    this.hooks.onFinish({ session: this.session, frames, summary, endedEarly });
  }

  destroy(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    if (debugGlobals().__bbRuntime === this) delete debugGlobals().__bbRuntime;
  }
}
