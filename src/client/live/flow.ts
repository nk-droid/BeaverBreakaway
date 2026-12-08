import { connectRealtime, disconnectRealtime } from '@devvit/web/client';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import {
  nextRoundStart,
  type LiveJoinResponse,
  type LiveMatchSnapshot,
  type LivePlayer,
  type LiveRealtimeMessage,
  type LiveResultResponse,
} from '../../shared/contracts/live.ts';
import { parseIso } from '../../shared/contracts/time.ts';
import { shortName } from '../shell/format.ts';
import { InputController } from '../input/controller.ts';
import { isApiRequestError, type ApiClient } from '../shell/api.ts';
import type { ServerClock } from '../shell/clock.ts';
import { chip } from '../shell/chips.ts';
import { modeBadge } from '../shell/controls.ts';
import { harnessParam } from '../shell/debug.ts';
import { h, icon, setText } from '../shell/dom.ts';
import { releasePreviewArt } from '../shell/map-preview.ts';
import { createPlayStage, type PlayStage } from '../shell/play-layout.ts';
import type { GameModule } from '../shell/session.ts';
import type { SettingsStore } from '../shell/settings.ts';
import { liveLobbyView, type LobbyModel } from '../shell/views/live-lobby.ts';
import { liveResultsView } from '../shell/views/live-results.ts';
import { loadingView } from '../shell/views/loading.ts';
import type { View } from '../shell/views/view.ts';
import { dropIn } from '../shell/motion.ts';
import { slotStyle } from './colours.ts';
import { LiveNet, type NetStatus, type RealtimeConnector } from './net.ts';
import type { LiveLocalResult, LiveRuntime, StandingRow } from './runtime.ts';
import type { LiveMount } from './mount.ts';

/**
 * The live daily's screens (D-037): Lobby -> LivePlaying -> LiveResults.
 * One match at a time lives here across those screens (its net connection,
 * runtime, stage and canvas); leaving them for any other screen tears it
 * down. Today's ranked play joins a live round; if this server has no live
 * routes the shell falls back to the solo ranked run. A logged-out visitor
 * joins as a guest (D-046): the same race, labelled Guest, never ranked.
 */

export const LIVE_SCREENS = ['Lobby', 'LivePlaying', 'LiveResults'] as const;
export type LiveScreen = (typeof LIVE_SCREENS)[number];

type Go = (screen: LiveScreen | 'Launch' | 'Leaderboard', payload?: unknown) => boolean;

export type LiveFlowDeps = {
  main: HTMLElement;
  api: ApiClient;
  clock: ServerClock;
  settings: SettingsStore;
  manifest(): DailyManifest | null;
  loadGame(): Promise<GameModule>;
  /** tryGo on the shell's machine. */
  go: Go;
  screen(): string;
  /** No live routes on this server: play the solo ranked run instead. */
  soloRanked(): void;
  /** The visitor is logged out, so a join will be a guest's (until the server says otherwise). */
  guest(): boolean;
  signIn(): void;
  /** A join failure worth a full error screen (offline, rate limited). */
  fail(error: unknown): void;
};

type Match = {
  join: LiveJoinResponse;
  net: LiveNet;
  players: LivePlayer[];
  myName: string;
  startAtMs: number;
  joinClosesAtMs: number;
  finishAtMs: number;
  resultAtMs: number;
  status: NetStatus;
  runtime: LiveRuntime | null;
  stage: PlayStage | null;
  mount: LiveMount | null;
  input: InputController | null;
  local: LiveLocalResult | null;
  result: LiveResultResponse | null;
  resultTried: boolean;
  fetching: boolean;
  timers: number[];
  cleanups: (() => void)[];
  lobbyCleanups: (() => void)[];
  starting: boolean;
};

const STORE_KEY = 'bb:live';

const remember = (match: { matchId: string; finishAtMs: number } | null): void => {
  try {
    if (match) localStorage.setItem(STORE_KEY, JSON.stringify(match));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // Storage unavailable: reopening mid-match just joins the next round instead.
  }
};

const remembered = (): { matchId: string; finishAtMs: number } | null => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as { matchId?: unknown; finishAtMs?: unknown } | null;
    if (raw && typeof raw.matchId === 'string' && typeof raw.finishAtMs === 'number') return { matchId: raw.matchId, finishAtMs: raw.finishAtMs };
  } catch {
    // Ignore.
  }
  return null;
};

const isMessage = (value: unknown): value is LiveRealtimeMessage => {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.t === 'inputs') return Number.isInteger(m.slot) && Number.isInteger(m.from) && Array.isArray(m.d) && Array.isArray(m.b);
  if (m.t === 'roster') return m.players === undefined || Array.isArray(m.players);
  return m.t === 'result' && typeof m.matchId === 'string';
};

/** Devvit realtime, with messages checked before they reach the netcode. */
export const devvitRealtime: RealtimeConnector = ({ channel, onMessage, onConnect, onDisconnect }) => {
  connectRealtime({
    channel,
    onMessage: (data) => {
      if (isMessage(data)) onMessage(data);
    },
    onConnect: () => onConnect(),
    onDisconnect: () => onDisconnect(),
  });
  return { disconnect: () => disconnectRealtime(channel) };
};

export class LiveFlow {
  private readonly deps: LiveFlowDeps;
  private match: Match | null = null;
  private lobby: (View & { update(model: LobbyModel): void }) | null = null;
  private results: ReturnType<typeof liveResultsView> | null = null;
  private token = 0;
  /** Set when the server has no live routes: today's ranked play stays solo. */
  unavailable = false;

  constructor(deps: LiveFlowDeps) {
    this.deps = deps;
  }

  /** A match from this device that is still running (the page was reopened mid-match). */
  resumable(): boolean {
    const saved = remembered();
    return saved !== null && saved.finishAtMs > this.deps.clock.now();
  }

  /** The machine left the live screens: drop the match entirely. */
  leftLiveScreens(): void {
    this.teardown();
  }

  // ---------------------------------------------------------------- join

  /** Launch's primary button, "Join next round" on results, or a resume: shows the lobby and joins. */
  join(): void {
    this.teardown();
    if (!this.deps.go('Lobby', {})) return;
    const token = ++this.token;
    void this.doJoin(token);
  }

  private async doJoin(token: number): Promise<void> {
    let join: LiveJoinResponse;
    const sentAt = performance.now();
    try {
      join = await this.deps.api.liveJoin({ attempts: 2 });
    } catch (error) {
      if (token !== this.token) return;
      if (isApiRequestError(error) && error.status === 404 && error.code === 'NOT_FOUND') {
        this.unavailable = true;
        this.deps.soloRanked();
        return;
      }
      if (isApiRequestError(error) && error.code === 'AUTH_REQUIRED') {
        this.deps.go('Launch');
        this.deps.signIn();
        return;
      }
      this.deps.fail(error);
      return;
    }
    if (token !== this.token) return;
    this.deps.clock.sync(join.serverNow, sentAt, performance.now());
    const me = join.players.find((p) => p.isMe);
    const realtime = harnessParam('realtime') === '0' ? null : devvitRealtime;
    // Its callbacks run only after start(), by which time `match` exists.
    const net = new LiveNet({
      api: { liveInputs: (batch) => this.deps.api.liveInputs(batch, { attempts: 1 }), liveMatch: (id, since) => this.deps.api.liveMatch(id, since, { attempts: 1 }) },
      clock: this.deps.clock,
      join,
      connect: realtime,
      events: {
        roster: (players) => this.onRoster(match, players),
        snapshot: (snapshot) => this.onSnapshot(match, snapshot),
        status: (status) => this.onStatus(match, status),
        result: () => void this.fetchResult(match, true),
      },
    });
    const match: Match = {
      join,
      players: join.players,
      myName: me?.displayName ?? '',
      startAtMs: parseIso(join.startAt) ?? 0,
      joinClosesAtMs: parseIso(join.joinClosesAt) ?? 0,
      finishAtMs: parseIso(join.finishAt) ?? 0,
      resultAtMs: parseIso(join.resultAt) ?? 0,
      status: 'connecting',
      net,
      runtime: null,
      stage: null,
      mount: null,
      input: null,
      local: null,
      result: null,
      resultTried: false,
      fetching: false,
      timers: [],
      cleanups: [],
      lobbyCleanups: [],
      starting: false,
    };
    this.match = match;
    remember({ matchId: join.matchId, finishAtMs: match.finishAtMs });
    match.net.start();
    this.renderLobby();
    const now = this.deps.clock.now();
    // Load the game chunk while waiting; then go in once joining closes (or at once when resuming).
    const manifest = this.deps.manifest();
    if (manifest) void this.deps.loadGame().then((module) => module.prepare?.(manifest)).catch(() => undefined);
    const enterAt = Math.max(0, match.joinClosesAtMs + 150 - now);
    const enter = (): void => { void this.enterPlay(match).catch((error: unknown) => {
      if (match === this.match) this.deps.fail(error);
    }); };
    match.timers.push(window.setTimeout(enter, enterAt));
    // Android can suspend a timer while Reddit moves the app between surfaces.
    // Re-check the server clock rather than relying on one wall-clock timeout.
    const check = (): void => {
      if (match === this.match && !match.starting && !match.mount && this.deps.clock.now() >= match.joinClosesAtMs + 150) enter();
    };
    const pulse = window.setInterval(check, 1000);
    const resume = (): void => { if (!document.hidden) check(); };
    document.addEventListener('visibilitychange', resume);
    match.lobbyCleanups.push(() => { window.clearInterval(pulse); document.removeEventListener('visibilitychange', resume); });
  }

  private onRoster(match: Match, players: { slot: number; displayName: string }[] | undefined): void {
    if (!players) {
      void match.net.poll();
      return;
    }
    if (match.starting) return;
    match.players = players.map((p) => ({ ...p, isMe: p.displayName === match.myName }));
    this.renderLobby();
  }

  private onSnapshot(match: Match, snapshot: LiveMatchSnapshot): void {
    if (!match.starting) {
      match.players = snapshot.players;
      this.renderLobby();
    }
    if (snapshot.phase === 'FINISHED' && this.deps.screen() === 'LiveResults') void this.fetchResult(match, false);
  }

  private onStatus(match: Match, status: NetStatus): void {
    match.status = status;
    this.renderLobby();
    this.renderBanner(match);
  }

  private lobbyModel(): LobbyModel {
    const match = this.match;
    if (!match) return { phase: 'joining', startAtMs: null, joinClosesAtMs: null, players: [], status: null, guest: this.deps.guest() };
    return {
      phase: match.starting ? 'starting' : 'waiting',
      startAtMs: match.startAtMs,
      joinClosesAtMs: match.joinClosesAtMs,
      players: match.players,
      status: match.status,
      guest: match.join.guest === true,
    };
  }

  private renderLobby(): void {
    this.lobby?.update(this.lobbyModel());
  }

  leave(): void {
    const match = this.match;
    if (match && this.deps.clock.now() < match.joinClosesAtMs) void this.deps.api.liveLeave(match.join.matchId, { attempts: 2 }).catch(() => undefined);
    remember(null);
    this.teardown();
    this.deps.go('Launch');
  }

  // ---------------------------------------------------------------- play

  private async enterPlay(match: Match): Promise<void> {
    if (match !== this.match || match.starting) return;
    if (this.deps.clock.now() >= match.finishAtMs) {
      remember(null);
      this.deps.fail(new Error('The race ended while connecting. Join the next race.'));
      return;
    }
    match.starting = true;
    this.renderLobby();
    // The roster is final once joining closes; the snapshot says which slot is ours.
    const snapshot = await match.net.poll();
    if (match !== this.match) return;
    if (!snapshot) {
      // Never start a simulation with a stale/incomplete roster. The heartbeat
      // retries a bounded request; Leave remains available while reconnecting.
      match.starting = false;
      match.status = 'reconnecting';
      this.renderLobby();
      return;
    }
    const players = snapshot.players;
    const mine = players.find((p) => p.isMe) ?? players.find((p) => p.displayName === match.myName);
    const manifest = this.deps.manifest();
    if (!mine || !manifest || manifest.contentHash !== match.join.contentHash) {
      remember(null);
      this.deps.fail(new Error('This race is not for this post’s river.'));
      return;
    }
    let mountLive: typeof import('./mount.ts').mountLiveMatch;
    let loadingTimer = 0;
    try {
      const loading = (async () => {
        const module = await this.deps.loadGame();
        if (match !== this.match) throw new Error('Race closed');
        await module.prepare?.(manifest);
        await module.prepareLive?.(manifest, players.map((p) => p.slot));
        return (await import('./mount.ts')).mountLiveMatch;
      })();
      mountLive = await Promise.race([loading, new Promise<never>((_resolve, reject) => {
        loadingTimer = window.setTimeout(() => reject(new Error('The game took too long to load. Return and join the next race.')), 20_000);
        match.timers.push(loadingTimer);
      })]);
    } catch (error) {
      if (match === this.match) this.deps.fail(error);
      return;
    } finally {
      window.clearTimeout(loadingTimer);
    }
    if (match !== this.match) return;
    const input = new InputController();
    match.input = input;
    const stage = createPlayStage({
      mode: 'ranked',
      badge: match.join.guest === true ? 'guest' : 'ranked',
      input,
      settings: this.deps.settings,
      onResize: () => match.mount?.resize(),
    });
    match.stage = stage;
    stage.hud.update({ timeLeftMs: match.finishAtMs - match.startAtMs });
    const session = {
      matchId: match.join.matchId,
      manifest,
      players,
      mySlot: mine.slot,
      startAtMs: match.startAtMs,
      finishAtMs: match.finishAtMs,
      resultAtMs: match.resultAtMs,
      clock: this.deps.clock,
      input,
      settings: this.deps.settings,
    };
    const hooks = {
      hud: stage.hud,
      standings: (rows: StandingRow[]) => this.renderStandings(match, rows),
      status: (status: NetStatus) => this.onStatus(match, status),
      onFinish: (local: LiveLocalResult) => {
        match.local = local;
        window.setTimeout(() => this.deps.go('LiveResults', { matchId: match.join.matchId }), 0);
      },
    };
    this.deps.main.append(stage.root);
    stage.root.hidden = true;
    stage.root.classList.add('live-play');
    try {
      match.mount = mountLive(stage.gameHost, session, hooks, match.net, {
        reducedMotion: () => this.deps.settings.reducedMotion(),
        pilot: harnessParam('livepilot'),
      });
    } catch (error) {
      this.deps.fail(error);
      return;
    }
    match.runtime = match.mount.runtime;
    // Fill in everything the server already holds (a resumed match catches up here).
    void match.net.poll();
    this.addOverlays(match);
    for (const cleanup of match.lobbyCleanups.splice(0)) cleanup();
    releasePreviewArt();
    if (!this.deps.go('LivePlaying', { matchId: match.join.matchId })) return;
  }

  private addOverlays(match: Match): void {
    const stage = match.stage!;
    const standings = h('ol', { class: 'live-standings', label: 'Live standings' });
    const banner = h('p', { class: 'live-banner', role: 'status', hidden: true }, icon('refresh'), h('span', { text: 'Reconnecting…' }));
    stage.field.append(standings, banner);
    this.renderStandings(match, match.runtime?.standings() ?? []);
    // Keep the chips clear of the mini-map (top right) as it shows, hides, grows or the field resizes.
    const relayout = (): void => this.layoutStandings(match);
    const map = stage.field.querySelector('.minimap');
    const watch = new MutationObserver(relayout);
    if (map) watch.observe(map, { attributes: true, attributeFilter: ['hidden', 'style', 'data-expanded'] });
    const resize = new ResizeObserver(relayout);
    resize.observe(stage.field);
    match.cleanups.push(() => {
      watch.disconnect();
      resize.disconnect();
    });
    relayout();
  }

  /** The chips' row ends left of the mini-map; when that leaves little room they go compact (a shortened name and the score, D-044). */
  private layoutStandings(match: Match): void {
    const field = match.stage?.field;
    const list = field?.querySelector<HTMLElement>('.live-standings');
    if (!field || !list) return;
    const box = field.getBoundingClientRect();
    const map = field.querySelector<HTMLElement>('.minimap');
    let right = 6;
    if (map && !map.hidden) {
      const rect = map.getBoundingClientRect();
      if (rect.width > 0) right = Math.max(6, Math.round(box.right - rect.left + 6));
    }
    list.style.right = `${right}px`;
    list.dataset.compact = String(box.width - right - 6 < 240);
  }

  /**
   * A chip per beaver: its name (or "You") and its banked score, striped in
   * its slot's colour; never a shape (D-044). Compact chips show the short
   * form of the name ("Mossy" for "Mossy Otter") so eight fit in three rows
   * beside the mini-map on a phone.
   */
  private renderStandings(match: Match, rows: StandingRow[]): void {
    const list = match.stage?.field.querySelector('.live-standings');
    if (!list) return;
    list.replaceChildren(
      ...rows.map((row) =>
        h(
          'li',
          {
            class: 'live-chip',
            data: { me: String(row.me), slot: String(row.slot) },
            label: `${row.place}. ${row.me ? 'You' : row.name}: ${row.score}`,
            attrs: { style: slotStyle(row.slot), title: row.me ? 'You' : row.name },
          },
          h('span', { class: 'live-chip-name', text: row.me ? 'You' : row.name }),
          h('span', { class: 'live-chip-short', text: row.me ? 'You' : shortName(row.name), attrs: { 'aria-hidden': 'true' } }),
          h('b', { class: 'live-chip-score', text: String(row.score) })
        )
      )
    );
  }

  private renderBanner(match: Match): void {
    const banner = match.stage?.field.querySelector<HTMLElement>('.live-banner');
    if (banner) banner.hidden = match.status !== 'reconnecting';
  }

  /** Countdown over the field until the start, then the round runs on the clock. */
  private countdown(match: Match): void {
    const stage = match.stage;
    const runtime = match.runtime;
    if (!stage || !runtime) return;
    const number = h('b', { class: 'countdown-number' });
    const beavers = `${match.players.length} ${match.players.length === 1 ? 'beaver' : 'beavers'}`;
    const guest = match.join.guest === true;
    const note = h(
      'p',
      { class: 'countdown-note' },
      h('span', { class: 'countdown-chips', attrs: { 'aria-hidden': 'true' } }, modeBadge(guest ? 'guest' : 'ranked'), chip('users', String(match.players.length), beavers, 'wood')),
      h('span', { class: 'sr-only', text: `Live race: ${beavers}. ${guest ? 'Guest race, not ranked.' : 'Ranked daily.'}` })
    );
    const box = h('div', { class: 'countdown', role: 'timer', attrs: { 'aria-live': 'assertive' } }, number, note);
    const tick = (): void => {
      if (match !== this.match) return;
      const left = match.startAtMs - this.deps.clock.now();
      if (left <= 0) {
        box.remove();
        runtime.start();
        stage.field.focus({ preventScroll: true });
        return;
      }
      const shown = String(Math.ceil(left / 1000));
      if (number.textContent !== shown) dropIn(number);
      setText(number, shown);
      match.timers.push(window.setTimeout(tick, Math.min(100, left)));
    };
    if (match.startAtMs > this.deps.clock.now()) stage.overlay.replaceChildren(box);
    tick();
  }

  // ---------------------------------------------------------------- results

  private async fetchResult(match: Match, prompted: boolean): Promise<void> {
    if (match !== this.match || match.result || match.fetching || (match.resultTried && !prompted)) return;
    match.resultTried = true;
    match.fetching = true;
    try {
      await this.fetchResultLoop(match);
    } finally {
      match.fetching = false;
    }
  }

  private async fetchResultLoop(match: Match): Promise<void> {
    const deadline = match.resultAtMs + 30_000;
    for (let attempt = 1; match === this.match && !match.result; attempt += 1) {
      const wait = match.resultAtMs - this.deps.clock.now();
      if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait + 50));
      if (match !== this.match) return;
      try {
        const result = await this.deps.api.liveResult(match.join.matchId, { attempts: 1 });
        if (match !== this.match) return;
        match.result = result;
        remember(null);
        // Every sample is final by now: pull the last of them, then settle the device's own simulation.
        await match.net.settleInputs();
        if (match !== this.match) return;
        if (match.runtime) match.local = match.runtime.settle();
        const debug = globalThis as unknown as { __bbDebug?: boolean; __bbLiveResult?: unknown };
        if (debug.__bbDebug) debug.__bbLiveResult = { server: result, local: match.local };
        this.results?.confirm(result);
        match.net.stop();
        return;
      } catch (error) {
        if (match !== this.match) return;
        const code = isApiRequestError(error) ? error.code : null;
        if (code === 'CHALLENGE_UNAVAILABLE' || code === 'NOT_FOUND') {
          this.results?.fail('Not scored yet: your device’s count is shown.');
          return;
        }
        if (this.deps.clock.now() > deadline) {
          this.results?.fail('Server unreachable: your device’s count is shown.');
          return;
        }
        const hint = isApiRequestError(error) ? error.retryAfterMs : null;
        await new Promise((resolve) => window.setTimeout(resolve, Math.min(4_000, Math.max(hint ?? 0, 600 * attempt))));
      }
    }
  }

  // ---------------------------------------------------------------- rendering

  /** The shell renders a live screen. */
  render(screen: LiveScreen): View {
    this.lobby = null;
    this.results = null;
    const match = this.match;
    const title = this.deps.manifest()?.title ?? 'today’s river';
    if (screen === 'Lobby') {
      this.lobby = liveLobbyView(this.deps.clock, { leave: () => this.leave() }, this.lobbyModel(), title);
      return this.lobby;
    }
    if (screen === 'LivePlaying' && match?.stage) {
      const stage = match.stage;
      stage.root.hidden = false;
      this.countdown(match);
      this.renderBanner(match);
      return { el: stage.root, focus: stage.field };
    }
    if (screen === 'LiveResults' && match) {
      const local = match.local ?? match.runtime?.localResult() ?? { matchId: match.join.matchId, standings: [], finalStateHash: '', confirmed: false };
      // The canvas is done. The net stays open (late inputs, the result message) and the
      // simulation stays alive so it can settle on the final inputs.
      for (const cleanup of match.cleanups.splice(0)) cleanup();
      match.mount?.destroy();
      match.mount = null;
      match.runtime?.destroy();
      match.stage?.destroy();
      match.stage = null;
      match.input?.destroy();
      const view = liveResultsView(
        local,
        match.runtime?.mySlot ?? 0,
        title,
        {
          raceAgain: () => this.join(),
          leaderboard: () => this.deps.go('Leaderboard', { from: 'results' }),
          toLaunch: () => this.deps.go('Launch'),
          signIn: () => this.deps.signIn(),
        },
        { guest: match.join.guest === true }
      );
      this.results = view;
      if (match.result) view.confirm(match.result);
      else void this.fetchResult(match, false);
      return { ...view, el: this.withNextRound(view.el) };
    }
    return loadingView({ steps: ['game', 'paint'], title: 'Getting the race ready' });
  }

  /** Results: the next round you can join (the one right after yours closes before it ends). */
  private withNextRound(el: HTMLElement): HTMLElement {
    const time = h('b', { class: 'live-next-time' });
    const line = h(
      'p',
      { class: 'live-next', attrs: { title: 'Next round you can join' } },
      icon('hourglass'),
      h('span', { attrs: { 'aria-hidden': 'true' }, text: 'Next race' }),
      h('span', { class: 'sr-only', text: 'Next round you can join starts in ' }),
      time
    );
    const update = (): void => {
      if (!line.isConnected && this.deps.screen() !== 'LiveResults') return;
      const left = nextRoundStart(this.deps.clock.now()) - this.deps.clock.now();
      const total = Math.max(0, Math.ceil(left / 1000));
      setText(time, `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`);
      window.setTimeout(update, 250);
    };
    el.querySelector('.results-actions')?.before(line);
    update();
    return el;
  }

  private teardown(): void {
    const match = this.match;
    this.match = null;
    this.token += 1;
    if (!match) return;
    for (const timer of match.timers) window.clearTimeout(timer);
    for (const cleanup of match.lobbyCleanups.splice(0)) cleanup();
    for (const cleanup of match.cleanups.splice(0)) cleanup();
    match.net.stop();
    match.mount?.destroy();
    match.runtime?.destroy();
    match.stage?.destroy();
    match.input?.destroy();
  }
}
