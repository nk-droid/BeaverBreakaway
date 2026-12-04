import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';
import { LIVE_RULES, sampleDeadline, type LiveInputAck, type LiveInputBatch } from '../../shared/contracts/live.ts';

/**
 * Our own input samples on their way to the server (D-037), with no timers
 * or I/O so it can be tested exactly. The live runtime records each sample
 * as it is read; the sender asks `take(now)` for a batch every frame and
 * gets one at most every `inputBatchMs`, holding every sample not yet
 * acknowledged whose deadline (`start + k*100 ms + 600 ms`, server clock) is
 * still ahead. Resending is harmless: the server keeps the first value it
 * stored. A sample the server reports late, or one whose deadline passes
 * without an acknowledgement, is final as "no input" (the server repeats the
 * previous direction), and the caller corrects its own prediction.
 */

type OwnState = 'pending' | 'acked' | 'late' | 'expired';

/** Samples per request accepted by POST /api/live/inputs. */
export const MAX_BATCH = 10;
type Own = { direction: number; build: boolean; state: OwnState };

export type BatcherOptions = { batchMs?: number; maxInFlight?: number };

export class InputBatcher {
  readonly matchId: string;
  readonly startAtMs: number;
  private readonly batchMs: number;
  private readonly maxInFlight: number;
  private readonly own: (Own | undefined)[] = [];
  private lastTakeAt = Number.NEGATIVE_INFINITY;
  private inFlight = 0;
  /** Batches sent, for diagnostics. */
  sent = 0;

  constructor(matchId: string, startAtMs: number, options: BatcherOptions = {}) {
    this.matchId = matchId;
    this.startAtMs = startAtMs;
    this.batchMs = options.batchMs ?? LIVE_RULES.inputBatchMs;
    this.maxInFlight = options.maxInFlight ?? 2;
  }

  deadline(sample: number): number {
    return sampleDeadline(this.startAtMs, sample);
  }

  /** Records our sample `sample` (called once per sample, in order). */
  record(sample: number, direction: number, build: boolean): void {
    if (this.own[sample] !== undefined) return;
    this.own[sample] = { direction, build, state: 'pending' };
  }

  state(sample: number): OwnState | 'none' {
    return this.own[sample]?.state ?? 'none';
  }

  /** Pending samples whose deadline has passed; each is reported once and is then final as "no input". */
  expire(now: number): number[] {
    const out: number[] = [];
    this.own.forEach((own, sample) => {
      if (own?.state === 'pending' && now > this.deadline(sample)) {
        own.state = 'expired';
        out.push(sample);
      }
    });
    return out;
  }

  /**
   * The batch to send now, or null (not due yet, nothing pending, or too many
   * requests open). `force` skips the cadence (the page is being hidden).
   */
  take(now: number, force = false): LiveInputBatch | null {
    if (!force && (now - this.lastTakeAt < this.batchMs || this.inFlight >= this.maxInFlight)) return null;
    let from = -1;
    let to = -1;
    this.own.forEach((own, sample) => {
      if (own?.state !== 'pending' || now > this.deadline(sample)) return;
      if (from < 0) from = sample;
      // The server takes 1-10 samples per batch; the rest go out with the next one.
      if (sample - from < MAX_BATCH) to = sample;
    });
    if (from < 0) return null;
    const directions: number[] = [];
    const builds: number[] = [];
    for (let sample = from; sample <= to; sample += 1) {
      // The runtime records every sample in order (idle while hidden), so there are no holes.
      const own = this.own[sample];
      directions.push(own?.direction ?? IDLE_DIRECTION);
      if (own?.build) builds.push(sample);
    }
    this.lastTakeAt = now;
    this.inFlight += 1;
    this.sent += 1;
    return { matchId: this.matchId, from, directions, builds };
  }

  /** The server answered `batch`. Returns the samples it called late (final as "no input"). */
  ack(batch: LiveInputBatch, ack: LiveInputAck): { late: number[] } {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const end = batch.from + batch.directions.length;
    const inBatch = (sample: number): boolean => sample >= batch.from && sample < end;
    for (const sample of ack.accepted) {
      const own = this.own[sample];
      if (own && inBatch(sample) && own.state !== 'late') own.state = 'acked';
    }
    const late: number[] = [];
    for (const sample of ack.late) {
      const own = this.own[sample];
      if (own && inBatch(sample) && own.state !== 'acked' && own.state !== 'late') {
        own.state = 'late';
        late.push(sample);
      }
    }
    return { late };
  }

  /** The request for `batch` failed: everything in it stays pending and goes out with the next batch. */
  failed(_batch: LiveInputBatch): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  /** Our recorded samples, for the debug transcript. */
  recorded(): { sample: number; direction: number; build: boolean; state: OwnState }[] {
    return this.own.flatMap((own, sample) => (own ? [{ sample, direction: own.direction, build: own.build, state: own.state }] : []));
  }
}
