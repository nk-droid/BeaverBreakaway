import type { DailyPostData } from './manifest.ts';

/**
 * Platform adapter contracts. Server code depends only on these ports;
 * src/server/platform provides the Devvit implementation and the in-memory
 * fakes used by every test. Nothing here may be imported by the client.
 */

export type ZMember = { member: string; score: number };

/** Plain Redis commands. Missing values are `undefined`, never null. */
export interface RedisReads {
  get(key: string): Promise<string | undefined>;
  mGet(keys: string[]): Promise<(string | undefined)[]>;
  hGet(key: string, field: string): Promise<string | undefined>;
  hGetAll(key: string): Promise<Record<string, string>>;
  zScore(key: string, member: string): Promise<number | undefined>;
  zCard(key: string): Promise<number>;
  /** Rank-ordered slice, inclusive stop like Redis ZRANGE. */
  zRange(key: string, start: number, stop: number, options?: { reverse?: boolean }): Promise<ZMember[]>;
  /** Members with min <= score <= max, ascending, at most `limit`. */
  zRangeByScore(key: string, min: number, max: number, limit: number): Promise<ZMember[]>;
}

export interface RedisWrites {
  /** `nx` sets only if absent; returns false when it did not set. */
  set(key: string, value: string, options?: { nx?: boolean; expireAtMs?: number }): Promise<boolean>;
  del(...keys: string[]): Promise<void>;
  incrBy(key: string, delta: number): Promise<number>;
  hSet(key: string, values: Record<string, string>): Promise<void>;
  /** Sets one field only if it is absent (first write wins); true when it set it (D-038). */
  hSetNX(key: string, field: string, value: string): Promise<boolean>;
  hDel(key: string, fields: string[]): Promise<void>;
  hIncrBy(key: string, field: string, delta: number): Promise<number>;
  zAdd(key: string, ...members: ZMember[]): Promise<void>;
  zRem(key: string, members: string[]): Promise<void>;
  /** Absolute expiry; adapters convert to the platform's relative form. */
  expireAt(key: string, atMs: number): Promise<void>;
}

/** Writes queued inside MULTI; nothing is applied until exec. */
export interface RedisTx {
  multi(): Promise<void>;
  set(key: string, value: string, options?: { expireAtMs?: number }): Promise<void>;
  del(...keys: string[]): Promise<void>;
  incrBy(key: string, delta: number): Promise<void>;
  hSet(key: string, values: Record<string, string>): Promise<void>;
  hDel(key: string, fields: string[]): Promise<void>;
  hIncrBy(key: string, field: string, delta: number): Promise<void>;
  zAdd(key: string, ...members: ZMember[]): Promise<void>;
  zRem(key: string, members: string[]): Promise<void>;
  expireAt(key: string, atMs: number): Promise<void>;
  /**
   * 'committed' when every queued write applied; 'conflict' when a watched
   * key changed after WATCH (nothing applied). Other failures throw.
   */
  exec(): Promise<'committed' | 'conflict'>;
  /** Abandons queued writes and releases watched keys. */
  discard(): Promise<void>;
  /** Releases watched keys without queuing (use on every early exit). */
  unwatch(): Promise<void>;
}

export interface RedisPort extends RedisReads, RedisWrites {
  /** Starts an optimistic transaction watching `keys`. Read with this port, then multi(). */
  watch(...keys: string[]): Promise<RedisTx>;
}

/** Outcome of an external post write, classified for safe recovery. */
export type CreatePostOutcome =
  | { kind: 'created'; postId: string }
  /** Definitely not created (rejected before or by the platform with a definite answer). */
  | { kind: 'failed'; retryable: boolean; message: string }
  /** The write may or may not have happened (timeout, crash, ambiguous error). */
  | { kind: 'unknown'; message: string };

export type AppPost = {
  postId: string;
  createdAtMs: number;
  title: string;
  /** Parsed post data if it is a daily reference, else null. */
  postData: DailyPostData | null;
  removed: boolean;
};

export interface RedditPort {
  /** Creates the daily custom post as the app account in this installation's subreddit. */
  submitDailyPost(input: {
    title: string;
    postData: DailyPostData;
    textFallback: string;
  }): Promise<CreatePostOutcome>;
  /** Bounded newest-first listing of posts authored by the app in this subreddit. */
  listRecentAppPosts(limit: number): Promise<AppPost[]>;
  /** null when the post does not exist or cannot be read. */
  getPost(postId: string): Promise<AppPost | null>;
  /** Authoritative moderator check for a user in this subreddit. */
  isModerator(userId: string): Promise<boolean>;
  /** Public display name, or null if the account is unavailable. */
  displayName(userId: string): Promise<string | null>;
  /** Posts a comment on a post as the app account. */
  submitComment(postId: string, text: string): Promise<void>;
}

/** Trusted request identity, from Devvit context only. */
export type RequestContext = {
  userId: string | undefined;
  username: string | undefined;
  postId: string | undefined;
  subredditName: string | undefined;
  /** The current post's public post data as delivered by the platform (untrusted shape; parse it). */
  postData: unknown;
  /**
   * Reddit's logged-out visitor ID (signed-in users have one too). Used only
   * for a logged-out guest's live seat, and only hashed (D-046); never
   * stored, logged or ranked. Absent when the platform sends none.
   */
  loid?: string | undefined;
};

export interface ClockPort {
  now(): number;
}

export interface IdPort {
  /** Cryptographically random URL-safe ID (>= 128 bits). */
  randomId(): string;
}

export type LogEvent = {
  action: string;
  status: 'ok' | 'error' | 'warn';
  dayKey?: string;
  contentHash?: string;
  runId?: string;
  publicationId?: string;
  durationMs?: number;
  /** Categorized error, never tokens, identities or request bodies. */
  error?: string;
};

export interface LogPort {
  event(entry: LogEvent): void;
}

export type SchedulerPort = {
  /** Schedules a one-off run of a declared task (used for watchdog follow-ups). */
  runOnce(task: string, atMs: number, data?: Record<string, string>): Promise<string>;
};

/** Realtime broadcast (C7). Clients cannot publish; only the server sends. */
export type RealtimePort = {
  send(channel: string, message: unknown): Promise<void>;
};

export type Deps = {
  realtime: RealtimePort;
  redis: RedisPort;
  reddit: RedditPort;
  context: () => RequestContext;
  clock: ClockPort;
  ids: IdPort;
  log: LogPort;
  scheduler: SchedulerPort;
};
