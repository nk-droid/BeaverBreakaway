import type { LiveInputAck, LiveInputBatch, LiveJoinResponse, LiveMatchSnapshot, LiveRealtimeMessage } from '../../shared/contracts/live.ts';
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
  /** Our own samples that ended up final as "no input" (late, or never acknowledged). */
  lostOwn?(samples: number[]): void;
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
  private polling = false;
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
        this.table.apply(message.slot, { from: message.from, directions: message.d, builds: message.b });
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
      for (const run of snapshot.inputs) {
        const builds = new Set(run.builds);
        run.directions.forEach((direction, i) => {
          const sample = run.from + i;
          if (direction === null) {
            if (sample <= snapshot.confirmedThrough) table.set(run.slot, sample, null, false, true);
            return;
          }
          table.set(run.slot, sample, direction, builds.has(sample), true);
        });
      }
      table.finalizeThrough(snapshot.confirmedThrough);
    }
    this.events.snapshot?.(snapshot);
  }

  /** Whether some sample is still unheard well past its deadline (a missed message or a silent player). */
  private lagging(now: number): boolean {
    const table = this.table;
    if (!table) return false;
    const due = Math.floor((now - this.startAtMs - 600 - MISSED_AFTER_MS) / 100);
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
    const needed = this.realtime !== 'on' || this.failures > 0 || this.table?.hasGap() === true || this.lagging(now);
    return needed ? POLL_RECOVERY_MS : POLL_HEALTHY_MS;
  }

  /** One snapshot request (also callable directly, e.g. to resume after reopening). */
  async poll(): Promise<LiveMatchSnapshot | null> {
    if (this.polling || this.stopped) return null;
    this.polling = true;
    const since = this.table ? this.table.firstUnknown() : 0;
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
    } finally {
      this.polling = false;
    }
    this.refreshStatus();
    if (!this.stopped && !(snapshot?.phase === 'FINISHED' && this.options.clock.now() > this.finishAtMs + 2_000)) {
      this.schedulePoll(this.nextPollDelay());
    }
    return snapshot;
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
    const lost = batcher.expire(now);
    if (lost.length > 0) this.events.lostOwn?.(lost);
    const batch = batcher.take(now, force);
    if (batch) void this.send(batch);
    if (now < this.finishAtMs + 1_000) this.flushSoon();
  }

  private async send(batch: LiveInputBatch): Promise<void> {
    const batcher = this.batcher!;
    const sentAt = this.monotonic();
    try {
      const ack = await this.options.api.liveInputs(batch);
      this.options.clock.sync?.(ack.serverNow, sentAt, this.monotonic());
      const { late } = batcher.ack(batch, ack);
      if (late.length > 0) this.events.lostOwn?.(late);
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
