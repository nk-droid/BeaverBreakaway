import type { LiveInputAck, LiveInputBatch, LiveJoinResponse, LiveMatchSnapshot, LiveRealtimeMessage } from '../../shared/contracts/live.ts';
import { LIVE_RULES, sampleFinalAt } from '../../shared/contracts/live.ts';
import { parseIso } from '../../shared/contracts/time.ts';
import type { InputBatcher } from './batcher.ts';
import type { InputTable } from './inputs.ts';

/**
 * The live match's network side (D-037): our input batches out, every other
 * slot's inputs in. Realtime is the fast path; a gap in a slot's sample
 * numbers, samples still unheard well after their deadline, or a realtime
 * channel that will not connect fall back to polling
 * `GET /api/live/match/:id?since=N` every ~500 ms (otherwise a slow 2 s
 * check). Snapshots are the server's truth and may correct anything,
 * including our own samples. Repeated request failures show "Reconnecting".
 */

export type NetStatus = 'connecting' | 'live' | 'polling' | 'reconnecting';

export type RealtimeConnector = (options: {
  channel: string;
  onMessage(message: LiveRealtimeMessage): void;
  onConnect(): void;
  onDisconnect(): void;
}) => { disconnect(): void };

export type LiveNetApi = {
  liveInputs(batch: LiveInputBatch): Promise<LiveInputAck>;
  liveMatch(matchId: string, since: number): Promise<LiveMatchSnapshot>;
};

export type LiveNetClock = { now(): number; sync?(serverNowIso: string, sentAt: number, receivedAt: number): boolean };

export type LiveNetEvents = {
  roster?(players: { slot: number; displayName: string }[]): void;
  snapshot?(snapshot: LiveMatchSnapshot): void;
  result?(matchId: string): void;
  status?(status: NetStatus): void;
};

export type LiveNetOptions = {
  api: LiveNetApi;
  clock: LiveNetClock;
  join: LiveJoinResponse;
  connect: RealtimeConnector | null;
  events: LiveNetEvents;
  /** Monotonic ms for round trips and timers (performance.now by default). */
  monotonic?: () => number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
};

export const POLL_RECOVERY_MS = 500;
/** The highest sample whose final instant (D-042, `sampleFinalAt`) has strictly passed at `nowMs`, or -1. */
export const lastFinalSample = (startMs: number, nowMs: number): number => {
  let k = Math.min(599, Math.floor((nowMs - startMs - LIVE_RULES.inputGraceMs - LIVE_RULES.commitMarginMs) / 100));
  while (k >= 0 && sampleFinalAt(startMs, k) >= nowMs) k -= 1;
  while (k < 599 && sampleFinalAt(startMs, k + 1) < nowMs) k += 1;
  return Math.max(-1, k);
};
export const POLL_HEALTHY_MS = 2_000;
/** Samples still unknown this long after their deadline count as missed messages. */
const MISSED_AFTER_MS = 300;
const FAILURES_FOR_RECONNECTING = 2;

export class LiveNet {
  readonly matchId: string;
  /** Who hears about rosters, snapshots, results and status (the lobby, then the match runtime). */
  events: LiveNetEvents;
  private readonly options: LiveNetOptions;
  private readonly monotonic: () => number;
  private connection: { disconnect(): void } | null = null;
  private realtime: 'off' | 'connecting' | 'on' = 'off';
  private table: InputTable | null = null;
  private batcher: InputBatcher | null = null;
  private mySlot = -1;
  private status: NetStatus = 'connecting';
  private failures = 0;
  private pollTimer = 0;
  private sendTimer = 0;
  private inflight: Promise<LiveMatchSnapshot | null> | null = null;
  /**
   * Our samples whose deadline passed without an acknowledgement, or that an
   * ack called late: the server may or may not hold them (a request can time
   * out after it was stored, a commit can land after the deadline).
   * Polls start at the earliest of them until a snapshot settles each one.
   */
  private readonly ownUncertain = new Set<number>();
  private stopped = false;
  private lastPollAt = Number.NEGATIVE_INFINITY;
  private startAtMs: number;
  private finishAtMs: number;
  /** Diagnostics. */
  polls = 0;
  messages = 0;

  constructor(options: LiveNetOptions) {
    this.options = options;
    this.events = options.events;
    this.matchId = options.join.matchId;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.startAtMs = parseIso(options.join.startAt) ?? 0;
    this.finishAtMs = parseIso(options.join.finishAt) ?? 0;
  }

  get netStatus(): NetStatus {
    return this.status;
  }

  get realtimeConnected(): boolean {
    return this.realtime === 'on';
  }

  private setTimer(fn: () => void, ms: number): number {
    return (this.options.setTimer ?? ((f, t) => window.setTimeout(f, t)))(fn, ms);
  }

  private clearTimer(id: number): void {
    (this.options.clearTimer ?? ((t) => window.clearTimeout(t)))(id);
  }

  private setStatus(next: NetStatus): void {
    if (next === this.status) return;
    this.status = next;
    this.events.status?.(next);
  }

  private refreshStatus(): void {
    if (this.failures >= FAILURES_FOR_RECONNECTING) this.setStatus('reconnecting');
    else if (this.realtime === 'on') this.setStatus('live');
    else if (this.realtime === 'connecting' && this.polls === 0) this.setStatus('connecting');
    else this.setStatus('polling');
  }

  /** Opens realtime (falling back to polling if it cannot) and starts the poll loop. */
  start(): void {
    const connect = this.options.connect;
    if (connect) {
      try {
        this.realtime = 'connecting';
        this.connection = connect({
          channel: this.options.join.channel,
          onMessage: (message) => this.onMessage(message),
          onConnect: () => {
            this.realtime = 'on';
            this.refreshStatus();
          },
          onDisconnect: () => {
            this.realtime = 'off';
            this.refreshStatus();
            this.schedulePoll(0);
          },
        });
      } catch {
        this.realtime = 'off';
        this.connection = null;
      }
    }
    this.refreshStatus();
    this.schedulePoll(this.realtime === 'off' ? 0 : POLL_HEALTHY_MS);
  }

  /** The round is starting: inputs now flow into `table`, and our batches go out from `batcher`. */
  attachMatch(table: InputTable, batcher: InputBatcher, mySlot: number, timing?: { startAtMs: number; finishAtMs: number }): void {
    this.table = table;
    this.batcher = batcher;
    this.mySlot = mySlot;
    if (timing) {
      this.startAtMs = timing.startAtMs;
      this.finishAtMs = timing.finishAtMs;
    }
    this.flushSoon();
  }

  private onMessage(message: LiveRealtimeMessage): void {
    this.messages += 1;
    if (this.realtime !== 'on') {
      // A message proves the channel works even if onConnect was missed.
      this.realtime = 'on';
      this.refreshStatus();
    }
    switch (message.t) {
      case 'inputs': {
        if (!this.table || message.slot === this.mySlot) return;
        // Relays carry only values the server stored, so they may correct a sample we had written off.
        this.table.apply(message.slot, { from: message.from, directions: message.d, builds: message.b }, true);
        if (this.table.hasGap()) this.schedulePoll(0);
        return;
      }
      case 'roster':
        this.events.roster?.(message.players);
        return;
      case 'result':
        if (message.matchId === this.matchId) this.events.result?.(message.matchId);
        return;
    }
  }

  /** Applies a snapshot: the server's values win; nulls count only where the deadline has passed. */
  applySnapshot(snapshot: LiveMatchSnapshot): void {
    const table = this.table;
    if (table) {
      // Nothing is written off before its final instant (D-042): an accepted write can still be
      // landing after the deadline. The server's confirmedThrough follows the same rule.
      const serverNow = parseIso(snapshot.serverNow) ?? this.options.clock.now();
      const finalThrough = Math.min(snapshot.confirmedThrough, lastFinalSample(this.startAtMs, serverNow));
      for (const run of snapshot.inputs) {
        const builds = new Set(run.builds);
        run.directions.forEach((direction, i) => {
          const sample = run.from + i;
          if (direction === null) {
            if (sample <= finalThrough) {
              table.set(run.slot, sample, null, false, true);
              if (run.slot === this.mySlot) this.ownUncertain.delete(sample);
            }
            return;
          }
          table.set(run.slot, sample, direction, builds.has(sample), true);
          if (run.slot === this.mySlot) this.ownUncertain.delete(sample);
        });
      }
      // An uncertain sample the snapshot did not list (beyond its range) and that is final is "no input".
      for (const sample of [...this.ownUncertain]) {
        const listed = snapshot.inputs.some((run) => run.slot === this.mySlot && sample >= run.from && sample < run.from + run.directions.length);
        if (!listed && sample <= finalThrough) {
          table.set(this.mySlot, sample, null, false, true);
          this.ownUncertain.delete(sample);
        }
      }
      table.finalizeThrough(finalThrough);
    }
    this.events.snapshot?.(snapshot);
  }

  /** Whether some sample is still unheard well past its deadline (a missed message or a silent player). */
  private lagging(now: number): boolean {
    const table = this.table;
    if (!table) return false;
    const due = Math.floor((now - this.startAtMs - LIVE_RULES.inputGraceMs - MISSED_AFTER_MS) / 100);
    return due >= 0 && table.confirmedBelow() <= Math.min(599, due);
  }

  private schedulePoll(ms: number): void {
    if (this.stopped) return;
    if (this.pollTimer) this.clearTimer(this.pollTimer);
    this.pollTimer = this.setTimer(() => {
      this.pollTimer = 0;
      void this.poll();
    }, ms);
  }

  private nextPollDelay(): number {
    const now = this.options.clock.now();
    const needed = this.realtime !== 'on' || this.failures > 0 || this.ownUncertain.size > 0 || this.table?.hasGap() === true || this.lagging(now);
    return needed ? POLL_RECOVERY_MS : POLL_HEALTHY_MS;
  }

  /** The sample a snapshot should start from: the first one unknown anywhere, or an uncertain one of ours. */
  private since(): number {
    if (!this.table) return 0;
    let since = this.table.firstUnknown();
    for (const sample of this.ownUncertain) since = Math.min(since, sample);
    return since;
  }

  /**
   * One snapshot request (also callable directly, e.g. to resume); joins one
   * already in flight. `fresh` waits for that one and then asks again, so the
   * answer is no older than the call (settling after the last deadline).
   */
  async poll(options: { fresh?: boolean } = {}): Promise<LiveMatchSnapshot | null> {
    if (this.stopped) return null;
    if (this.inflight) {
      const joined = await this.inflight;
      if (!options.fresh || this.stopped) return joined;
      if (this.inflight) return this.inflight;
    }
    const run = this.pollOnce().finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async pollOnce(): Promise<LiveMatchSnapshot | null> {
    const since = this.since();
    const sentAt = this.monotonic();
    let snapshot: LiveMatchSnapshot | null = null;
    try {
      snapshot = await this.options.api.liveMatch(this.matchId, since);
      this.options.clock.sync?.(snapshot.serverNow, sentAt, this.monotonic());
      this.polls += 1;
      this.lastPollAt = sentAt;
      this.failures = 0;
      this.applySnapshot(snapshot);
    } catch {
      this.failures += 1;
    }
    this.refreshStatus();
    const settled = snapshot?.phase === 'FINISHED' && this.options.clock.now() > this.finishAtMs + LIVE_RULES.resultDelayMs && this.ownUncertain.size === 0;
    if (!this.stopped && !settled) {
      this.schedulePoll(this.nextPollDelay());
    }
    return snapshot;
  }

  /**
   * After the last deadline: polls (fresh) until every slot's every sample is
   * final and none of ours is uncertain, or `timeoutMs` passes.
   */
  async settleInputs(timeoutMs = 5_000): Promise<boolean> {
    const until = this.monotonic() + timeoutMs;
    for (;;) {
      await this.poll({ fresh: true });
      const done = this.table !== null && this.table.confirmedBelow() >= 600 && this.ownUncertain.size === 0;
      if (done || this.stopped || this.monotonic() >= until) return done;
      await new Promise((resolve) => this.setTimer(() => resolve(undefined), 300));
    }
  }

  /** Our samples awaiting the server's word (diagnostics and tests). */
  get uncertainOwn(): number[] {
    return [...this.ownUncertain].sort((a, b) => a - b);
  }

  get msSinceLastPoll(): number {
    return this.monotonic() - this.lastPollAt;
  }

  // ---------------------------------------------------------------- sending

  private flushSoon(): void {
    if (this.sendTimer || this.stopped) return;
    this.sendTimer = this.setTimer(() => {
      this.sendTimer = 0;
      this.flush();
    }, 50);
  }

  /** Sends a batch if one is due; keeps a light 50 ms loop going while the round runs. */
  flush(force = false): void {
    const batcher = this.batcher;
    if (!batcher || this.stopped) return;
    const now = this.options.clock.now();
    const expired = batcher.expire(now);
    if (expired.length > 0) {
      for (const sample of expired) this.ownUncertain.add(sample);
      this.schedulePoll(0);
    }
    const batch = batcher.take(now, force);
    if (batch) void this.send(batch);
    if (now < this.finishAtMs + LIVE_RULES.inputGraceMs) this.flushSoon();
  }

  private async send(batch: LiveInputBatch): Promise<void> {
    const batcher = this.batcher!;
    const sentAt = this.monotonic();
    try {
      const ack = await this.options.api.liveInputs(batch);
      this.options.clock.sync?.(ack.serverNow, sentAt, this.monotonic());
      // "Late" can also mean a slow commit of a batch that arrived in time (D-042): such a
      // sample is the server's to settle once it is final, so it waits with the uncertain ones.
      const { late } = batcher.ack(batch, ack);
      if (late.length > 0) {
        for (const sample of late) this.ownUncertain.add(sample);
        this.schedulePoll(0);
      }
      if (this.failures > 0) {
        this.failures = 0;
        this.refreshStatus();
      }
    } catch {
      batcher.failed(batch);
      this.failures += 1;
      this.refreshStatus();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) this.clearTimer(this.pollTimer);
    if (this.sendTimer) this.clearTimer(this.sendTimer);
    this.pollTimer = 0;
    this.sendTimer = 0;
    try {
      this.connection?.disconnect();
    } catch {
      // Already gone.
    }
    this.connection = null;
  }
}
