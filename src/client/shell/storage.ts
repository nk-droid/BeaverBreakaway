/**
 * Browser storage that may be missing, full or wiped (private windows,
 * embedded frames). Every read can come back empty and every write may be
 * dropped; callers always have a default.
 */

const PREFIX = 'bb:';

const store = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export const readJson = (key: string): unknown => {
  try {
    const raw = store()?.getItem(PREFIX + key) ?? null;
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
};

export const writeJson = (key: string, value: unknown): void => {
  try {
    const s = store();
    if (!s) return;
    if (value === null || value === undefined) s.removeItem(PREFIX + key);
    else s.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage is full or blocked; the in-memory value still applies this visit.
  }
};

/** Where the feed card asked the expanded view to open; only good briefly. */
export type LaunchRoute = 'launch' | 'leaderboard' | 'help' | 'practice';
const ROUTE_TTL_MS = 30_000;

export const writeRoute = (route: LaunchRoute, nowMs: number): void => writeJson('route', { route, at: nowMs });

export const takeRoute = (nowMs: number): LaunchRoute => {
  const value = readJson('route');
  writeJson('route', null);
  if (typeof value !== 'object' || value === null) return 'launch';
  const { route, at } = value as { route?: unknown; at?: unknown };
  if (typeof at !== 'number' || nowMs - at > ROUTE_TTL_MS || nowMs < at) return 'launch';
  return route === 'leaderboard' || route === 'help' || route === 'practice' ? route : 'launch';
};
