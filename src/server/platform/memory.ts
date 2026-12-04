import type { RedisPort, RedisTx, ZMember } from '../../shared/contracts/platform.ts';

type Entry =
  | { kind: 'string'; value: string }
  | { kind: 'hash'; value: Map<string, string> }
  | { kind: 'zset'; value: Map<string, number> };

type Op = () => void;

export type MemoryRedisControls = {
  /** Make the next N commands (reads or writes) throw, to simulate an outage. */
  failNext(count: number, message?: string): void;
  /** Make the next exec() throw after deciding its outcome (write applied or not). */
  failNextExec(mode: 'before-apply' | 'after-apply'): void;
  /** Number of keys currently stored (for invariant reports). */
  size(): number;
  keys(prefix?: string): string[];
  ttlOf(key: string): number | undefined;
};

/**
 * In-memory Redis with the semantics the server relies on: per-key versions
 * for WATCH/MULTI/EXEC conflict detection, absolute expiry driven by the
 * injected clock, sorted sets ordered by (score, member). For tests and the
 * local preview harness only.
 */
export const createMemoryRedis = (
  now: () => number
): RedisPort & { controls: MemoryRedisControls } => {
  const data = new Map<string, Entry>();
  const versions = new Map<string, number>();
  const expiry = new Map<string, number>();
  let failures = 0;
  let failMessage = 'memory redis unavailable';
  let execFailure: 'before-apply' | 'after-apply' | null = null;

  const bump = (key: string): void => {
    versions.set(key, (versions.get(key) ?? 0) + 1);
  };
  const guard = (): void => {
    if (failures > 0) {
      failures -= 1;
      throw new Error(failMessage);
    }
  };
  const live = (key: string): Entry | undefined => {
    const at = expiry.get(key);
    if (at !== undefined && now() >= at) {
      data.delete(key);
      expiry.delete(key);
      bump(key);
    }
    return data.get(key);
  };
  const typed = <K extends Entry['kind']>(key: string, kind: K): Extract<Entry, { kind: K }> | undefined => {
    const entry = live(key);
    if (entry && entry.kind !== kind) throw new Error(`WRONGTYPE ${key} is ${entry.kind}, not ${kind}`);
    return entry as Extract<Entry, { kind: K }> | undefined;
  };
  const hashOf = (key: string): Map<string, string> => {
    const found = typed(key, 'hash');
    if (found) return found.value;
    const created = new Map<string, string>();
    data.set(key, { kind: 'hash', value: created });
    return created;
  };
  const zsetOf = (key: string): Map<string, number> => {
    const found = typed(key, 'zset');
    if (found) return found.value;
    const created = new Map<string, number>();
    data.set(key, { kind: 'zset', value: created });
    return created;
  };
  const sorted = (key: string): ZMember[] =>
    [...(typed(key, 'zset')?.value ?? new Map<string, number>())]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score || (a.member < b.member ? -1 : a.member > b.member ? 1 : 0));
  const slice = <T>(rows: T[], start: number, stop: number): T[] => {
    const n = rows.length;
    const from = start < 0 ? Math.max(0, n + start) : start;
    const to = stop < 0 ? n + stop : stop;
    return rows.slice(from, to + 1);
  };
  const dropEmpty = (key: string): void => {
    const entry = data.get(key);
    if (entry && entry.kind !== 'string' && entry.value.size === 0) {
      data.delete(key);
      expiry.delete(key);
    }
  };

  // Synchronous primitives shared by direct commands and transactions.
  const w = {
    set(key: string, value: string, expireAtMs?: number): void {
      live(key);
      data.set(key, { kind: 'string', value });
      if (expireAtMs === undefined) expiry.delete(key);
      else expiry.set(key, expireAtMs);
      bump(key);
    },
    del(keys: string[]): void {
      for (const key of keys) {
        if (data.delete(key)) bump(key);
        expiry.delete(key);
      }
    },
    incrBy(key: string, delta: number): number {
      const entry = typed(key, 'string');
      const next = Number(entry?.value ?? '0') + delta;
      data.set(key, { kind: 'string', value: String(next) });
      bump(key);
      return next;
    },
    hSet(key: string, values: Record<string, string>): void {
      const hash = hashOf(key);
      for (const [field, value] of Object.entries(values)) hash.set(field, value);
      bump(key);
    },
    hDel(key: string, fields: string[]): void {
      const hash = typed(key, 'hash')?.value;
      if (!hash) return;
      for (const field of fields) hash.delete(field);
      dropEmpty(key);
      bump(key);
    },
    hIncrBy(key: string, field: string, delta: number): number {
      const hash = hashOf(key);
      const next = Number(hash.get(field) ?? '0') + delta;
      hash.set(field, String(next));
      bump(key);
      return next;
    },
    zAdd(key: string, members: ZMember[]): void {
      const set = zsetOf(key);
      for (const { member, score } of members) set.set(member, score);
      bump(key);
    },
    zRem(key: string, members: string[]): void {
      const set = typed(key, 'zset')?.value;
      if (!set) return;
      for (const member of members) set.delete(member);
      dropEmpty(key);
      bump(key);
    },
    expireAt(key: string, atMs: number): void {
      if (!live(key)) return;
      expiry.set(key, atMs);
      bump(key);
    },
  };

  const port: RedisPort & { controls: MemoryRedisControls } = {
    async get(key) {
      guard();
      return typed(key, 'string')?.value;
    },
    async mGet(keys) {
      guard();
      return keys.map((key) => typed(key, 'string')?.value);
    },
    async hGet(key, field) {
      guard();
      return typed(key, 'hash')?.value.get(field);
    },
    async hGetAll(key) {
      guard();
      return Object.fromEntries(typed(key, 'hash')?.value ?? []);
    },
    async zScore(key, member) {
      guard();
      return typed(key, 'zset')?.value.get(member);
    },
    async zCard(key) {
      guard();
      return typed(key, 'zset')?.value.size ?? 0;
    },
    async zRange(key, start, stop, options) {
      guard();
      const rows = sorted(key);
      if (options?.reverse) rows.reverse();
      return slice(rows, start, stop);
    },
    async zRangeByScore(key, min, max, limit) {
      guard();
      return sorted(key)
        .filter((row) => row.score >= min && row.score <= max)
        .slice(0, limit);
    },
    async set(key, value, options) {
      guard();
      if (options?.nx && live(key) !== undefined) return false;
      w.set(key, value, options?.expireAtMs);
      return true;
    },
    async del(...keys) {
      guard();
      w.del(keys);
    },
    async incrBy(key, delta) {
      guard();
      return w.incrBy(key, delta);
    },
    async hSet(key, values) {
      guard();
      w.hSet(key, values);
    },
    async hSetNX(key, field, value) {
      guard();
      if (typed(key, 'hash')?.value.has(field)) return false;
      w.hSet(key, { [field]: value });
      return true;
    },
    async hDel(key, fields) {
      guard();
      w.hDel(key, fields);
    },
    async hIncrBy(key, field, delta) {
      guard();
      return w.hIncrBy(key, field, delta);
    },
    async zAdd(key, ...members) {
      guard();
      w.zAdd(key, members);
    },
    async zRem(key, members) {
      guard();
      w.zRem(key, members);
    },
    async expireAt(key, atMs) {
      guard();
      w.expireAt(key, atMs);
    },
    async watch(...keys) {
      guard();
      for (const key of keys) live(key);
      const seen = new Map(keys.map((key) => [key, versions.get(key) ?? 0]));
      const queue: Op[] = [];
      let inMulti = false;
      let done = false;
      const enqueue = async (op: Op): Promise<void> => {
        if (!inMulti || done) throw new Error('Transaction write outside MULTI');
        queue.push(op);
      };
      const tx: RedisTx = {
        async multi() {
          inMulti = true;
        },
        set: (key, value, options) => enqueue(() => w.set(key, value, options?.expireAtMs)),
        del: (...dels) => enqueue(() => w.del(dels)),
        incrBy: (key, delta) => enqueue(() => void w.incrBy(key, delta)),
        hSet: (key, values) => enqueue(() => w.hSet(key, values)),
        hDel: (key, fields) => enqueue(() => w.hDel(key, fields)),
        hIncrBy: (key, field, delta) => enqueue(() => void w.hIncrBy(key, field, delta)),
        zAdd: (key, ...members) => enqueue(() => w.zAdd(key, members)),
        zRem: (key, members) => enqueue(() => w.zRem(key, members)),
        expireAt: (key, atMs) => enqueue(() => w.expireAt(key, atMs)),
        async exec() {
          if (done) throw new Error('Transaction already finished');
          done = true;
          guard();
          for (const key of keys) live(key);
          const changed = keys.some((key) => (versions.get(key) ?? 0) !== seen.get(key));
          if (changed) return 'conflict';
          if (execFailure === 'before-apply') {
            execFailure = null;
            throw new Error('exec failed before applying');
          }
          for (const op of queue) op();
          if (execFailure === 'after-apply') {
            execFailure = null;
            throw new Error('exec response lost after applying');
          }
          return 'committed';
        },
        async discard() {
          done = true;
        },
        async unwatch() {
          done = true;
        },
      };
      return tx;
    },
    controls: {
      failNext(count, message) {
        failures = count;
        if (message) failMessage = message;
      },
      failNextExec(mode) {
        execFailure = mode;
      },
      size: () => [...data.keys()].filter((key) => live(key) !== undefined).length,
      keys: (prefix = '') => [...data.keys()].filter((key) => key.startsWith(prefix) && live(key) !== undefined).sort(),
      ttlOf: (key) => expiry.get(key),
    },
  };
  return port;
};
