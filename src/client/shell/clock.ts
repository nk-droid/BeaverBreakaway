import { parseIso } from '../../shared/contracts/time.ts';

/**
 * Server time for the client. A sync records the server's `serverNow`
 * against a monotonic local reading, so later readings follow the monotonic
 * clock and ignore changes to the device's wall clock. Before any sync the
 * clock falls back to the device clock and says so.
 */
export class ServerClock {
  private readonly monotonic: () => number;
  private readonly wall: () => number;
  private anchorServer: number | null = null;
  private anchorLocal = 0;
  private uncertainty = Number.POSITIVE_INFINITY;

  constructor(monotonic: () => number = () => performance.now(), wall: () => number = () => Date.now()) {
    this.monotonic = monotonic;
    this.wall = wall;
  }

  get synced(): boolean {
    return this.anchorServer !== null;
  }

  /** Half the round trip of the best sync so far, in ms. */
  get uncertaintyMs(): number {
    return this.uncertainty;
  }

  /**
   * Records `serverNowIso` observed by a request sent at `sentAt` and
   * answered at `receivedAt` (both monotonic). The server instant is assumed
   * to be the midpoint. A sync with a tighter round trip replaces a looser
   * one; any sync replaces one older than a minute. Returns false for an
   * unparseable instant.
   */
  sync(serverNowIso: string, sentAt: number, receivedAt: number): boolean {
    const server = parseIso(serverNowIso);
    if (server === null || receivedAt < sentAt) return false;
    const half = (receivedAt - sentAt) / 2;
    const stale = this.monotonic() - this.anchorLocal > 60_000;
    if (this.anchorServer !== null && half > this.uncertainty && !stale) return true;
    this.anchorServer = server;
    this.anchorLocal = sentAt + half;
    this.uncertainty = half;
    return true;
  }

  /** Estimated server epoch milliseconds now. */
  now(): number {
    if (this.anchorServer === null) return this.wall();
    return this.anchorServer + (this.monotonic() - this.anchorLocal);
  }

  /** Monotonic local time at which the server clock reads `serverMs`. */
  localAt(serverMs: number): number {
    return this.monotonic() + (serverMs - this.now());
  }

  /** Server time minus device time (diagnostics). */
  get skewMs(): number {
    return this.now() - this.wall();
  }
}
