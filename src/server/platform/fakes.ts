import type {
  AppPost,
  ClockPort,
  CreatePostOutcome,
  Deps,
  IdPort,
  LogEvent,
  LogPort,
  RedditPort,
  RequestContext,
  SchedulerPort,
} from '../../shared/contracts/platform.ts';
import type { DailyPostData } from '../../shared/contracts/manifest.ts';
import { createMemoryRedis } from './memory.ts';

/** Test doubles for every platform port. Never used by the production entry. */

export type FakeClock = ClockPort & { set(ms: number): void; advance(ms: number): void };

export const createFakeClock = (startMs: number): FakeClock => {
  let at = startMs;
  return {
    now: () => at,
    set: (ms) => {
      at = ms;
    },
    advance: (ms) => {
      at += ms;
    },
  };
};

export const createSequentialIds = (prefix = 'id'): IdPort => {
  let n = 0;
  return {
    randomId: () => {
      n += 1;
      return `${prefix}${String(n).padStart(20, '0')}`;
    },
  };
};

/**
 * How the next submitDailyPost call behaves. 'created' is a confirmed
 * create; 'failed' definitely created nothing; 'lost' creates the post but
 * reports an unknown outcome (response lost); 'unknown' creates nothing yet
 * reports unknown (e.g. timeout before the platform acted).
 */
export type PostBehavior = 'created' | 'failed' | 'lost' | 'unknown';

export type FakeReddit = RedditPort & {
  posts: (AppPost & { body: string })[];
  comments: { postId: string; text: string }[];
  moderators: Set<string>;
  names: Map<string, string>;
  /** Queue of behaviors for upcoming creates; defaults to 'created'. */
  behaviors: PostBehavior[];
  /** Posts newer than this many entries are hidden from listings (eventual consistency). */
  hiddenNewest: number;
  createCalls: number;
  remove(postId: string): void;
};

export const createFakeReddit = (clock: ClockPort): FakeReddit => {
  let seq = 0;
  const fake: FakeReddit = {
    posts: [],
    comments: [],
    moderators: new Set(),
    names: new Map(),
    behaviors: [],
    hiddenNewest: 0,
    createCalls: 0,
    async submitDailyPost(input: { title: string; postData: DailyPostData; textFallback: string }): Promise<CreatePostOutcome> {
      fake.createCalls += 1;
      const behavior = fake.behaviors.shift() ?? 'created';
      if (behavior === 'failed') return { kind: 'failed', retryable: true, message: 'fake definite failure' };
      if (behavior === 'unknown') return { kind: 'unknown', message: 'fake timeout before create' };
      seq += 1;
      const postId = `t3_fake${seq}`;
      fake.posts.unshift({
        postId,
        createdAtMs: clock.now(),
        title: input.title,
        postData: input.postData,
        removed: false,
        body: input.textFallback,
      });
      return behavior === 'lost'
        ? { kind: 'unknown', message: 'fake response lost after create' }
        : { kind: 'created', postId };
    },
    async listRecentAppPosts(limit: number): Promise<AppPost[]> {
      return fake.posts.slice(fake.hiddenNewest, fake.hiddenNewest + limit).map(({ body: _b, ...post }) => post);
    },
    async getPost(postId: string): Promise<AppPost | null> {
      const found = fake.posts.find((post) => post.postId === postId);
      if (!found) return null;
      const { body: _b, ...post } = found;
      return post;
    },
    async isModerator(userId: string): Promise<boolean> {
      return fake.moderators.has(userId);
    },
    async displayName(userId: string): Promise<string | null> {
      return fake.names.get(userId) ?? null;
    },
    async submitComment(postId: string, text: string): Promise<void> {
      fake.comments.push({ postId, text });
    },
    remove(postId: string) {
      const found = fake.posts.find((post) => post.postId === postId);
      if (found) found.removed = true;
    },
  };
  return fake;
};

export const createMemoryLog = (): LogPort & { entries: LogEvent[] } => {
  const entries: LogEvent[] = [];
  return { entries, event: (entry) => void entries.push(entry) };
};

export const createFakeScheduler = (): SchedulerPort & { jobs: { task: string; atMs: number }[] } => {
  const jobs: { task: string; atMs: number }[] = [];
  return {
    jobs,
    runOnce: async (task, atMs) => {
      jobs.push({ task, atMs });
      return `job${jobs.length}`;
    },
  };
};

export const createFakeRealtime = (): { send(channel: string, message: unknown): Promise<void>; sent: { channel: string; message: unknown }[] } => {
  const sent: { channel: string; message: unknown }[] = [];
  return { sent, send: async (channel, message) => void sent.push({ channel, message }) };
};

export type TestPlatform = Deps & {
  realtime: ReturnType<typeof createFakeRealtime>;
  redis: ReturnType<typeof createMemoryRedis>;
  reddit: FakeReddit;
  clock: FakeClock;
  log: ReturnType<typeof createMemoryLog>;
  scheduler: ReturnType<typeof createFakeScheduler>;
  /** Sets the trusted identity for subsequent requests. */
  as(ctx: Partial<RequestContext>): void;
};

/** A complete fake platform. Identity is set with `as`, never from requests. */
export const createTestPlatform = (startMs: number): TestPlatform => {
  const clock = createFakeClock(startMs);
  let current: RequestContext = {
    userId: undefined,
    username: undefined,
    postId: undefined,
    subredditName: 'beaver_breakaway_dev',
    postData: undefined,
    loid: undefined,
  };
  return {
    realtime: createFakeRealtime(),
    redis: createMemoryRedis(clock.now),
    reddit: createFakeReddit(clock),
    clock,
    ids: createSequentialIds('run'),
    log: createMemoryLog(),
    scheduler: createFakeScheduler(),
    context: () => current,
    as: (ctx) => {
      current = { ...current, ...ctx };
    },
  };
};
