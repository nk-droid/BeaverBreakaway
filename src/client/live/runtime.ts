import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';
import type { Game, GameEvent, GameState } from '../../shared/contracts/engine.ts';
import { LIVE_RULES, type LiveEvent, type LiveGameState, type LiveMatchSnapshot, type LivePlayer } from '../../shared/contracts/live.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { seatName } from '../../shared/names.ts';
import { rulesFor, type Rules, type RulesVersion } from '../../shared/contracts/rules.ts';
import { setSoundEnabled, sfx, unlockAudio } from '../game/audio.ts';
import { DURATION_MS, DURATION_TICKS, STALL_MS, TICKS_PER_SAMPLE, TICK_MS, ticksDueAt } from '../game/driver.ts';
import { announcementFor, hudStateOf, sameHint, toastFor } from '../game/hud.ts';
import type { Atlas } from '../game/art/beaver.ts';
import { SCATTER_TICKS } from '../game/art/bumps.ts';
import type { MiniMapBeaver } from '../game/minimap.ts';
import type { FrameResult, SceneDriver, SceneExtension, SceneRuntime } from '../game/scene-runtime.ts';
import type { BuildHint, InputController } from '../input/controller.ts';
import type { HudController } from '../shell/session.ts';
import type { SettingsStore } from '../shell/settings.ts';
import { InputBatcher } from './batcher.ts';
import { liveBuildTarget, liveEngine, type LiveEngine } from './engine.ts';
import { InputTable } from './inputs.ts';
import type { LiveNet, NetStatus } from './net.ts';
import { LiveSimulation } from './rollback.ts';

/**
 * One live match on this device (D-037). The local player's samples are
 * read on the same fixed 30 Hz time base as solo play (tick k completes at
 * startAt + (k+1)/30 s, server clock), recorded once each, sent by the
 * batcher and known locally at once; everyone else's arrive over the net and
 * correct the prediction by rollback. The scene draws our beaver through a
 * bb-rules-1-shaped façade and the other beavers through `extension`.
 */

export type LiveSession = {
  matchId: string;
  manifest: DailyManifest;
  players: LivePlayer[];
  mySlot: number;
  startAtMs: number;
  finishAtMs: number;
  resultAtMs: number;
  clock: { now(): number };
  input: InputController;
  settings: SettingsStore;
};

export type StandingRow = { slot: number; name: string; score: number; carried: number; me: boolean; place: number;
};

export type LiveLocalResult = {
  matchId: string;
  /** The local prediction, labelled as such until the server's result arrives. */
  standings: (StandingRow & { bumps: number; logsLost: number; bestHaul: number; deposits: number; bridgesBuilt: number;
  })[];
  finalStateHash: string;
  confirmed: boolean;
};

export type LiveHooks = {
  hud: HudController;
  standings?(rows: StandingRow[]): void;
  status?(status: NetStatus): void;
  onFinish(result: LiveLocalResult): void;
};

/** A knocked-loose log in the air: from the scattering beaver to where the engine put it (world units). */
export type ScatterFlight = { id: string; slot: number; from: { x: number; y: number }; to: { x: number; y: number }; startMs: number; endMs: number;
};

/** A per-sample input source for harness pilots (`?livepilot=`), given the predicted game. */
export type LivePilot = (sample: number, state: LiveGameState, slot: number) => { direction: number; build: boolean };

/** A build press at a bridge another beaver is already building (D-040). */
export const TAKEN_TEXT = 'Someone else is building this';

type DebugGlobals = { __bbDebug?: boolean; __bbLive?: LiveRuntime; __bbRuntime?: unknown;
};

export const placesOf = <T extends { score: number; slot: number }>(rows: T[]): (T & { place: number })[] => {
  const sorted = rows.slice().sort((a, b) => b.score - a.score || a.slot - b.slot);
  return sorted.map((row) => ({ ...row, place: 1 + sorted.filter((other) => other.score > row.score).length,
  }));
};

export class LiveRuntime implements SceneRuntime {
  readonly session: LiveSession;
  readonly driver: SceneDriver;
  readonly table: InputTable;
  readonly sim: LiveSimulation;
  readonly batcher: InputBatcher;
  extension?: SceneExtension;
  private readonly engine: LiveEngine;
  private readonly hooks: LiveHooks;
  private readonly net: LiveNet | null;
  private readonly rules: Rules;
  private readonly pilot: LivePilot | null;
  private nextOwn = 0;
  private started = false;
  private reported = false;
  private hiddenSince: number | null = null;
  private facade: Game;
  private readonly logPositions = new Map<string, { x: number; y: number }>();
  private logsKey = 0;
  private lastLogCount = -1;
  private hint: BuildHint = { kind: 'none' };
  private hudKey = '';
  private standingsKey = '';
  private countdownShown = -1;
  private finalTick = -1;
  private readonly cleanups: (() => void)[] = [];
  private readonly liveListeners = new Set<(events: LiveEvent[]) => void>();
  /** Scattered logs still flying (presentation only): hidden from the scene's ground logs until they land. */
  private readonly flying = new Map<string, ScatterFlight>();
  private readonly startedAt = performance.now();

  constructor(session: LiveSession, hooks: LiveHooks, net: LiveNet | null, options: { engine?: LiveEngine; pilot?: LivePilot | null } = {}) {
    this.session = session;
    this.hooks = hooks;
    this.net = net;
    this.engine = options.engine ?? liveEngine;
    this.pilot = options.pilot ?? null;
    const rules = rulesFor(session.manifest.rulesVersion);
    if (!rules) throw new Error(`Unsupported rules version ${session.manifest.rulesVersion}`);
    this.rules = rules;
    for (const log of session.manifest.logs) this.logPositions.set(log.id, { x: log.positionX, y: log.positionY });
    this.table = new InputTable(session.players.length);
    this.sim = new LiveSimulation(this.engine, session.manifest, session.players.length, this.table);
    this.batcher = new InputBatcher(session.matchId, session.startAtMs);
    this.facade = this.buildFacade(true);
    const facade = (): Game => this.facade;
    this.driver = {
      get game() {
        return facade();
      },
      startAtMs: session.startAtMs,
      pose: (alpha) => this.pose(alpha),
      timeLeftMs: (now) => this.timeLeftMs(now),
    };

    net?.attachMatch(this.table, this.batcher, session.mySlot, { startAtMs: session.startAtMs, finishAtMs: session.finishAtMs,
    });
    if (net) {
      net.events.snapshot = (snapshot) => this.onSnapshot(snapshot);
      net.events.status = (status) => this.hooks.status?.(status);
    }

    setSoundEnabled(session.settings.get().sound);
    this.cleanups.push(session.settings.subscribe((s) => setSoundEnabled(s.sound)));
    const unlock = (): void => unlockAudio();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    const onVisibility = (): void => this.visibility(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    // rAF stops on hidden pages; keep recording (idle) samples and the clock moving.
    const background = window.setInterval(() => {
      if (document.hidden && this.started) this.frame(session.clock.now());
    }, 500);
    this.cleanups.push(() => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(background);
    });
    this.hooks.hud.update(hudStateOf(this.facade, this.timeLeftMs(session.clock.now())));
    const debug = globalThis as unknown as DebugGlobals;
    if (debug.__bbDebug) debug.__bbLive = this;
  }

  get mySlot(): number {
    return this.session.mySlot;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** Live events (bumps, scatters, everyone's deposits) for the beaver view and HUD. */
  onLiveEvents(listener: (events: LiveEvent[]) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  me(): LiveGameState['beavers'][number] {
    return this.sim.game.state.beavers[this.session.mySlot]!;
  }

  /** A seat's name; one this device has no name for gets the seat's stand-in, the same on every device (D-045). */
  nameOf(slot: number): string {
    const name = this.session.players.find((p) => p.slot === slot)?.displayName.trim();
    return name ? name : seatName(this.session.matchId, slot);
  }

  /** The countdown reached zero: input starts counting (the clock decides which sample is due). */
  start(): void {
    if (this.started) return;
    this.started = true;
    // Resuming mid-match: samples past their deadline are already final on the server
    // (whatever this device sent before, or nothing), so only later ones are ours to send.
    const now = this.session.clock.now();
    this.nextOwn = Math.max(this.nextOwn, Math.ceil((now - this.session.startAtMs - LIVE_RULES.inputGraceMs) / 100));
    if (!this.pilot) this.session.input.setEnabled(true);
    sfx.countdown(0);
  }

  timeLeftMs(now: number): number {
    if (this.sim.game.state.finished) return 0;
    return Math.min(DURATION_MS, Math.max(0, this.session.finishAtMs - now));
  }

  private tickTime(tick: number): number {
    return this.session.startAtMs + (tick + 1) * TICK_MS;
  }

  private visibility(hidden: boolean): void {
    const now = this.session.clock.now();
    if (hidden) {
      this.hiddenSince = now;
      // Record what is due (idle from now on) and send it at once, so the beaver stops
      // instead of the server repeating a held direction while the page is away.
      this.recordOwn(now, true);
      this.net?.flush(true);
    } else {
      this.hiddenSince = null;
    }
  }

  /** Reads and records our samples up to `now` (idle while hidden or stalled). */
  private recordOwn(now: number, hidden: boolean): void {
    if (!this.started) return;
    // Sample k is read on tick 3k, which is processed once more than 3k ticks are due.
    const due = ticksDueAt(now - this.session.startAtMs);
    let recorded = false;
    while (this.nextOwn < 600 && this.nextOwn * TICKS_PER_SAMPLE < due) {
      const sample = this.nextOwn;
      const at = this.tickTime(sample * TICKS_PER_SAMPLE);
      const neutral = hidden || this.hiddenSince !== null || now - at > STALL_MS;
      let read = { direction: IDLE_DIRECTION, build: false };
      if (!neutral) read = this.pilot ? this.pilot(sample, this.sim.game.state, this.mySlot) : this.session.input.sample();
      this.batcher.record(sample, read.direction, read.build);
      this.table.set(this.mySlot, sample, read.direction, read.build);
      this.nextOwn += 1;
      recorded = true;
    }
    if (recorded && !hidden) this.net?.flush();
  }

  /** Set when the server's roster differs from the one this match was built with (the shell rebuilds). */
  rosterMismatch = false;

  private onSnapshot(snapshot: LiveMatchSnapshot): void {
    if (snapshot.players.length !== this.session.players.length) this.rosterMismatch = true;
  }

  frame(now: number): FrameResult {
    if (!this.started) {
      const left = Math.ceil((this.session.startAtMs - now) / 1000);
      if (left >= 1 && left <= 3 && left !== this.countdownShown) {
        this.countdownShown = left;
        sfx.countdown(left);
      }
      return { alpha: 0, events: [], running: false };
    }
    this.recordOwn(now, document.hidden);
    const target = ticksDueAt(now - this.session.startAtMs);
    const beforeTick = this.sim.tick;
    const beforeRollback = this.sim.rollbacks;
    const liveEvents = this.sim.advanceTo(target);
    const flightsChanged = this.trackFlights(liveEvents);
    // A rollback can replace state at the same tick. Flight landings can change
    // ground-log presentation between ticks, so neither may be skipped.
    const changed = this.sim.tick !== beforeTick || this.sim.rollbacks !== beforeRollback || flightsChanged;
    if (changed) {
      const logsDirty =
        this.sim.rollbacks !== beforeRollback ||
        flightsChanged ||
        liveEvents.some((e) => e.type === 'pickup' || e.type === 'scatter');
      this.facade = this.buildFacade(logsDirty);
    }
    const events = this.mapEvents(liveEvents);
    const quiet = document.hidden;
    for (const event of events) this.react(event, quiet);
    if (liveEvents.length > 0) {
      for (const listener of this.liveListeners) listener(liveEvents);
      this.reactLive(liveEvents, quiet);
    }

    if (changed) {
      const hint = this.buildHint();
      if (!sameHint(hint, this.hint)) {
        this.hint = hint;
        this.session.input.setBuildHint(hint);
      }
    }
    const timeLeft = this.timeLeftMs(now);
    const hud = hudStateOf(this.facade, timeLeft);
    const key = `${hud.score}|${hud.carried}|${Math.ceil(timeLeft / 1000)}|${hud.returnHome}`;
    if (key !== this.hudKey) {
      this.hudKey = key;
      this.hooks.hud.update(hud);
    }
    if (changed) {
      const rows = this.standings();
      const standingsKey = rows.map((r) => `${r.slot}:${r.score}:${r.carried}`).join(',');
      if (standingsKey !== this.standingsKey) {
        this.standingsKey = standingsKey;
        this.hooks.standings?.(rows);
      }
    }
    const seconds = Math.ceil(timeLeft / 1000);
    if (seconds <= 5 && seconds >= 1 && seconds !== this.finalTick) {
      this.finalTick = seconds;
      if (!quiet) sfx.finalTick();
    }
    if (this.sim.game.state.finished) this.finish();
    const alpha = this.sim.game.state.finished
      ? 1
      : Math.min(1, Math.max(0, ((now - this.session.startAtMs) * 30) / 1000 - this.sim.tick));
    return { alpha, events, running: !this.sim.game.state.finished };
  }

  /** The build prompt from the engine's own live rule (shared bridges, D-040). */
  private buildHint(): BuildHint {
    const target = liveBuildTarget(this.sim.game, this.session.mySlot);
    if (target === null) return { kind: 'none' };
    if (target.status === 'BUILDING') return { kind: 'building' };
    if (target.status === 'TAKEN') return { kind: 'taken' };
    if (target.affordable) return { kind: 'ready', cost: target.cost };
    return { kind: 'short', cost: target.cost, need: target.need };
  }

  /**
   * After the bell: applies every input that arrived since (the last ~0.6 s
   * of samples are final only after their deadlines) and returns the settled
   * local result. Called once all samples are final.
   */
  settle(): LiveLocalResult {
    this.sim.advanceTo(DURATION_TICKS);
    return this.localResult();
  }

  private pose(alpha: number): { x: number; y: number } {
    return this.sim.pose(this.mySlot, alpha);
  }

  /**
   * Starts a flight for each newly scattered log (it lands on the tick it can
   * be picked up, D-040) and drops flights that have landed.
   */
  private trackFlights(events: LiveEvent[]): boolean {
    let changed = false;
    const now = performance.now();
    const state = this.sim.game.state;
    for (const e of events) {
      if (e.type !== 'scatter') continue;
      const from = state.beavers[e.slot];
      for (const log of e.logs) {
        changed = true;
        this.flying.set(log.id, {
          id: log.id,
          slot: e.slot,
          from: { x: from?.playerX ?? log.x, y: from?.playerY ?? log.y },
          to: { x: log.x, y: log.y },
          startMs: now,
          endMs: now + SCATTER_TICKS * TICK_MS,
        });
      }
    }
    for (const [id, flight] of this.flying) if (now >= flight.endMs) {
      this.flying.delete(id);
      changed = true;
    }
    return changed;
  }

  /** Logs in the air right now, for the beaver view to draw. */
  flights(): readonly ScatterFlight[] {
    return [...this.flying.values()];
  }

  /** Our beaver in bb-rules-1 shape, over the shared world (logs, bridges). */
  private buildFacade(logsDirty = false): Game {
    const s = this.sim.game.state;
    const me = s.beavers[this.session.mySlot]!;
    const ids: string[] = [];
    let moved = false;
    for (const log of s.worldLogs) {
      // A log still in the air is drawn by the beaver view; it joins the ground when it lands.
      if (this.flying.has(log.id)) continue;
      ids.push(log.id);
      const known = this.logPositions.get(log.id);
      if (!known || known.x !== log.x || known.y !== log.y) {
        this.logPositions.set(log.id, { x: log.x, y: log.y });
        moved = true;
      }
    }
    if (logsDirty || moved || ids.length !== this.lastLogCount) {
      this.lastLogCount = ids.length;
      this.logsKey += 1;
    }
    const state: GameState = {
      rulesVersion: this.session.manifest.rulesVersion as RulesVersion,
      contentHash: s.contentHash,
      tick: s.tick,
      finished: s.finished,
      playerX: me.playerX,
      playerY: me.playerY,
      direction: me.direction,
      facing: me.facing,
      worldLogs: ids,
      carried: me.carried,
      banked: me.banked,
      spent: s.spent,
      bridges: s.bridges,
      construction: me.construction,
      score: me.score,
      metrics: {
        pickups: me.metrics.pickups,
        deposits: me.metrics.deposits,
        bestHaul: me.metrics.bestHaul,
        bridgesBuilt: me.metrics.bridgesBuilt,
        buildsStarted: 0,
        firstDepositTick: me.metrics.firstDepositTick,
      },
    };
    return { context: { manifest: this.session.manifest, rules: this.rules, blocked: this.sim.game.blocked, logPositions: this.logPositions,
      }, state,
    };
  }

  /** Live directional sample for immediate visual facing turn between 30 Hz ticks. */
  liveDirection(): number {
    return this.started && !this.pilot && !this.sim.game.state.finished && !this.hiddenSince ? this.session.input.currentDirection() : IDLE_DIRECTION;
  }

  /** Local player wears a live hat overlay over the shared `'bb-beaver'` atlas. */
  playerAtlas(base: Atlas): Atlas {
    return base;
  }

  /** True construction progress on a shared bridge, whoever is building it. */
  bridgeTicksLeft(bridgeId: string): number | null {
    for (const b of this.sim.game.state.beavers) if (b.construction?.bridgeId === bridgeId) return b.construction.ticksLeft;
    return null;
  }

  /** Every beaver for the mini-map as its slot marker (colour and shape); ours drawn as self at the scene's pose. */
  minimapBeavers(self: { x: number; y: number; facing: number }): MiniMapBeaver[] {
    return this.sim.game.state.beavers.map((b) =>
      b.slot === this.session.mySlot
        ? { ...self, self: true, slot: b.slot }
        : { x: b.playerX, y: b.playerY, facing: b.facing, slot: b.slot }
    );
  }

  logsVersion(): number {
    return this.logsKey;
  }

  logAt(id: string): { x: number; y: number } | null {
    return this.logPositions.get(id) ?? null;
  }

  /** Our events in solo shape for the scene; every bridge opening (bridges are shared). */
  private mapEvents(events: LiveEvent[]): GameEvent[] {
    const mine = this.session.mySlot;
    const out: GameEvent[] = [];
    for (const e of events) {
      switch (e.type) {
        case 'pickup':
          if (e.slot === mine) out.push({ type: 'pickup', tick: e.tick, logId: e.logId, carried: e.carried,
            });
          break;
        case 'capacityReached':
          if (e.slot === mine) out.push({ type: 'capacityReached', tick: e.tick });
          break;
        case 'deposit':
          if (e.slot === mine) out.push({ type: 'deposit', tick: e.tick, count: e.count, score: e.score,
            });
          break;
        case 'buildStart':
          if (e.slot === mine) out.push({ type: 'buildStart', tick: e.tick, bridgeId: e.bridgeId, cost: e.cost,
            });
          break;
        case 'buildFail':
          // TAKEN (live only, D-040) is announced by reactLive; the scene knows solo reasons.
          if (e.slot === mine && e.reason !== 'TAKEN') out.push({ type: 'buildFail', tick: e.tick, reason: e.reason, bridgeId: e.bridgeId, need: e.need,
            });
          break;
        case 'bridgeOpen':
          out.push({ type: 'bridgeOpen', tick: e.tick, bridgeId: e.bridgeId });
          break;
        case 'finished':
          out.push({ type: 'finished', tick: e.tick, score: e.scores[mine] ?? 0,
          });
          break;
        default:
          break;
      }
    }
    return out;
  }

  private react(event: GameEvent, quiet: boolean): void {
    const text = announcementFor(event);
    if (text && !quiet) this.hooks.hud.announce(text, toastFor(event));
    if (quiet) return;
    if (event.type === 'pickup') sfx.pickup(event.carried);
    else if (event.type === 'capacityReached') sfx.full();
    else if (event.type === 'deposit') sfx.deposit(event.count);
    else if (event.type === 'buildStart') sfx.build();
    else if (event.type === 'buildFail') sfx.buildFail();
    else if (event.type === 'bridgeOpen') sfx.bridgeOpen();
  }

  /** Bump and scatter announcements for the local player. */
  private reactLive(events: LiveEvent[], quiet: boolean): void {
    const mine = this.session.mySlot;
    for (const e of events) {
      if (e.type === 'buildFail' && e.slot === mine && e.reason === 'TAKEN') {
        if (!quiet) {
          this.hooks.hud.announce(TAKEN_TEXT, { icon: 'users', text: 'Taken' });
          sfx.buildFail();
        }
        continue;
      }
      if (e.type === 'bump' && e.slots.includes(mine)) {
        const other = e.slots[0] === mine ? e.slots[1] : e.slots[0];
        const lost = events.find((x) => x.type === 'scatter' && x.slot === mine && x.tick === e.tick);
        const theirs = events.find((x) => x.type === 'scatter' && x.slot === other && x.tick === e.tick);
        const lostN = lost?.type === 'scatter' ? lost.logs.length : 0;
        const theirN = theirs?.type === 'scatter' ? theirs.logs.length : 0;
        const logs = (n: number): string => `${n} ${n === 1 ? 'log' : 'logs'}`;
        const text =
          lostN > 0
            ? `${this.nameOf(other)} bumped you: ${logs(lostN)} dropped`
            : theirN > 0
              ? `You bumped ${this.nameOf(other)}: ${logs(theirN)} loose`
              : `Bumped into ${this.nameOf(other)}`;
        const toast = { icon: 'bump' as const, text: lostN > 0 ? `−${lostN}` : theirN > 0 ? `${theirN} loose` : 'Bump!',
        };
        if (!quiet) {
          this.hooks.hud.announce(text, toast);
          sfx.bump(lostN + theirN);
        }
      }
    }
  }

  standings(): StandingRow[] {
    const rows = this.sim.game.state.beavers.map((b) => ({
      slot: b.slot,
      name: this.nameOf(b.slot),
      score: b.score,
      carried: b.carried.length,
      me: b.slot === this.session.mySlot,
    }));
    return placesOf(rows);
  }

  /** The local prediction of the final standings. */
  localResult(): LiveLocalResult {
    const state = this.sim.game.state;
    const rows = placesOf(
      state.beavers.map((b) => ({
        slot: b.slot,
        name: this.nameOf(b.slot),
        score: b.score,
        carried: b.carried.length,
        me: b.slot === this.session.mySlot,
        bumps: b.metrics.bumps,
        logsLost: b.metrics.logsLost,
        bestHaul: b.metrics.bestHaul,
        deposits: b.metrics.deposits,
        bridgesBuilt: b.metrics.bridgesBuilt,
      }))
    );
    return { matchId: this.session.matchId, standings: rows, finalStateHash: this.sim.hash(), confirmed: this.table.confirmedBelow() >= 600,
    };
  }

  private finish(): void {
    if (this.reported) return;
    this.reported = true;
    this.session.input.setEnabled(false);
    this.session.input.setBuildHint({ kind: 'none' });
    if (!document.hidden) sfx.finish();
    this.hooks.hud.update(hudStateOf(this.facade, 0));
    this.hooks.onFinish(this.localResult());
  }

  /** Diagnostics for the harness and tests. */
  debugState(): Record<string, unknown> {
    const state = this.sim.game.state;
    return {
      tick: state.tick,
      mySlot: this.mySlot,
      players: this.session.players.length,
      beavers: state.beavers.map((b) => ({ slot: b.slot, x: b.playerX, y: b.playerY, carried: b.carried.length, score: b.score, bumps: b.metrics.bumps, logsLost: b.metrics.logsLost,
      })),
      worldLogs: state.worldLogs.length,
      confirmedBelow: this.table.confirmedBelow(),
      rollbacks: this.sim.rollbacks,
      resimulated: this.sim.resimulated,
      net: this.net ? { status: this.net.netStatus, realtime: this.net.realtimeConnected, polls: this.net.polls, messages: this.net.messages,
          } : null,
      sent: this.batcher.sent,
      hash: this.sim.hash(),
      uptimeMs: Math.round(performance.now() - this.startedAt),
      durationTicks: DURATION_TICKS,
    };
  }

  destroy(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.extension?.destroy?.();
    const debug = globalThis as unknown as DebugGlobals;
    if (debug.__bbLive === this) delete debug.__bbLive;
  }
}
