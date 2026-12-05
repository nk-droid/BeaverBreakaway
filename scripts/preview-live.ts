/**
 * Devvit realtime for the preview harness (C7, D-037).
 *
 * The real server publishes through its RealtimePort; the harness forwards
 * every message to this hub as well. Pages get a small injected shim that
 * turns Devvit's realtime subscription effect into an EventSource on
 * `/__rt?channel=…` and replays each message as the `devvit-message` window
 * event `connectRealtime` listens for, so the client's real realtime code
 * path runs unchanged.
 *
 * Controls (`/__ctl`): realtime=0|1 refuses or allows subscriptions (the
 * client then falls back to polling); rtDelay=<ms> delays every message
 * (exercises rollback).
 *
 * The preview's computer players (preview-bots.ts) listen in process with
 * `subscribe`: the same messages, with the same delay, as a page's
 * EventSource, and refused alike while realtime is off.
 */
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';

/** Injected into every harness page (serialized with toString). */
export const realtimeShim = (): void => {
  const sources = new Map<string, EventSource>();
  const deliver = (realtimeEvent: unknown): void => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'devvit-message', data: { realtimeEvent } } }));
  };
  addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: string; realtime?: { subscriptionIds?: string[] }; realtimeEffect?: { subscriptionIds?: string[] } } | null;
    if (!data || data.type !== 'devvit-internal') return;
    const ids = data.realtime?.subscriptionIds ?? data.realtimeEffect?.subscriptionIds;
    if (!Array.isArray(ids)) return;
    for (const channel of ids) {
      if (sources.has(channel)) continue;
      const source = new EventSource(`/__rt?channel=${encodeURIComponent(channel)}`);
      sources.set(channel, source);
      source.addEventListener('ready', () => deliver({ status: 0, event: { channel } }));
      source.onmessage = (message) => deliver({ event: { channel, data: { msg: JSON.parse(message.data as string) } } });
      source.onerror = () => deliver({ status: 1, event: { channel } });
    }
    for (const [channel, source] of sources) {
      if (!ids.includes(channel)) {
        source.close();
        sources.delete(channel);
      }
    }
  });
};

export const createRealtimeHub = () => {
  const subscribers = new Map<string, Set<(message: unknown) => void>>();
  const ctl = { realtime: true, rtDelay: 0 };
  let published = 0;

  const publish = (channel: string, message: unknown): void => {
    published += 1;
    const send = (): void => {
      for (const listener of subscribers.get(channel) ?? []) listener(message);
    };
    if (ctl.rtDelay > 0) setTimeout(send, ctl.rtDelay);
    else send();
  };

  const sse = (c: Context): Response | Promise<Response> => {
    const channel = c.req.query('channel') ?? '';
    if (!ctl.realtime || !/^[a-zA-Z0-9_]+$/.test(channel)) return c.text('realtime unavailable', 503);
    return streamSSE(c, async (stream) => {
      const queue: unknown[] = [];
      let wake: (() => void) | null = null;
      const listener = (message: unknown): void => {
        queue.push(message);
        wake?.();
      };
      let set = subscribers.get(channel);
      if (!set) subscribers.set(channel, (set = new Set()));
      set.add(listener);
      stream.onAbort(() => {
        set?.delete(listener);
        wake?.();
      });
      await stream.writeSSE({ event: 'ready', data: '{}' });
      while (!stream.aborted && ctl.realtime) {
        while (queue.length > 0) await stream.writeSSE({ data: JSON.stringify(queue.shift()) });
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 15_000);
        });
        wake = null;
      }
      set.delete(listener);
    });
  };

  /** An in-process listener on `channel`; null while realtime is refused. Returns an unsubscribe. */
  const subscribe = (channel: string, listener: (message: unknown) => void): (() => void) | null => {
    if (!ctl.realtime) return null;
    let set = subscribers.get(channel);
    if (!set) subscribers.set(channel, (set = new Set()));
    const mine = set;
    mine.add(listener);
    return () => {
      mine.delete(listener);
      if (mine.size === 0 && subscribers.get(channel) === mine) subscribers.delete(channel);
    };
  };

  const control = (q: Record<string, string>): void => {
    if (q.realtime !== undefined) ctl.realtime = q.realtime !== '0';
    if (q.rtDelay !== undefined) ctl.rtDelay = Math.max(0, Math.min(5_000, Number(q.rtDelay) || 0));
  };

  const status = (): Record<string, unknown> => ({
    realtime: ctl.realtime,
    rtDelay: ctl.rtDelay,
    rtPublished: published,
    rtSubscribers: [...subscribers.values()].reduce((n, s) => n + s.size, 0),
  });

  return { publish, sse, subscribe, control, status };
};
