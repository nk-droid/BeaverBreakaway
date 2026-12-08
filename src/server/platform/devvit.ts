import { randomBytes } from 'node:crypto';
import { context, realtime, reddit, redis, scheduler } from '@devvit/web/server';
import { parsePostData, type DailyPostData } from '../../shared/contracts/manifest.ts';
import type {
  AppPost,
  CreatePostOutcome,
  Deps,
  RedditPort,
  RedisPort,
  RedisTx,
} from '../../shared/contracts/platform.ts';

/**
 * Production adapters over @devvit/web/server. Every platform quirk is
 * normalized here and nowhere else:
 *  - missing values come back as undefined/null/'' depending on the command;
 *  - zero-valued numbers can be dropped on the wire;
 *  - EXPIRE is relative, so absolute deadlines are converted at write time;
 *  - a transaction conflict is reported as 'conflict', never as success.
 * docs/PLATFORM_VERIFICATION.md records what the real platform returned.
 */

const secondsUntil = (atMs: number): number => Math.max(1, Math.ceil((atMs - Date.now()) / 1000));
const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

/**
 * How exec() reports a WATCH conflict is not documented. Until the platform
 * probe proves otherwise, treat a null reply, an empty reply for a non-empty
 * queue, or an error mentioning the transaction/watch as a conflict.
 */
export const classifyExec = (
  result: unknown,
  queued: number
): 'committed' | 'conflict' => {
  if (result === null || result === undefined) return 'conflict';
  if (Array.isArray(result) && queued > 0 && result.length === 0) return 'conflict';
  return 'committed';
};
/**
 * Observed on Reddit (2026-12-03 playtest): a WATCH conflict makes exec()
 * throw "2 UNKNOWN: redis: transaction failed". Only that is a conflict;
 * any other error propagates so callers never mistake an outage for a race.
 */
export const isConflictError = (error: unknown): boolean =>
  error instanceof Error && /redis: transaction failed/i.test(error.message);

export const devvitRedis: RedisPort = {
  get: async (key) => orUndefined(await redis.get(key)),
  mGet: async (keys) => {
    if (keys.length === 0) return [];
    const values = (await redis.mGet(keys)) ?? [];
    return keys.map((_, i) => orUndefined(values[i]));
  },
  hGet: async (key, field) => orUndefined(await redis.hGet(key, field)),
  hGetAll: async (key) => (await redis.hGetAll(key)) ?? {},
  zScore: async (key, member) => {
    const score = await redis.zScore(key, member);
    return typeof score === 'number' ? score : undefined;
  },
  zCard: async (key) => Number((await redis.zCard(key)) ?? 0),
  zRange: async (key, start, stop, options) =>
    ((await redis.zRange(key, start, stop, { by: 'rank', ...(options?.reverse ? { reverse: true } : {}) })) ?? []).map(
      ({ member, score }) => ({ member, score: Number(score ?? 0) })
    ),
  zRangeByScore: async (key, min, max, limit) =>
    ((await redis.zRange(key, min, max, { by: 'score', limit: { offset: 0, count: limit } })) ?? []).map(
      ({ member, score }) => ({ member, score: Number(score ?? 0) })
    ),
  set: async (key, value, options) => {
    const reply = await redis.set(key, value, {
      ...(options?.nx ? { nx: true } : {}),
      ...(options?.expireAtMs !== undefined ? { expiration: new Date(options.expireAtMs) } : {}),
    });
    // NX on an existing key replies with an empty value instead of OK.
    return Boolean(reply);
  },
  del: async (...keys) => {
    if (keys.length > 0) await redis.del(...keys);
  },
  incrBy: async (key, delta) => Number(await redis.incrBy(key, delta)),
  hSet: async (key, values) => {
    await redis.hSet(key, values);
  },
  hSetNX: async (key, field, value) => Number(await redis.hSetNX(key, field, value)) === 1,
  hDel: async (key, fields) => {
    if (fields.length > 0) await redis.hDel(key, fields);
  },
  hIncrBy: async (key, field, delta) => Number(await redis.hIncrBy(key, field, delta)),
  zAdd: async (key, ...members) => {
    if (members.length > 0) await redis.zAdd(key, ...members);
  },
  zRem: async (key, members) => {
    if (members.length > 0) await redis.zRem(key, members);
  },
  expireAt: async (key, atMs) => {
    await redis.expire(key, secondsUntil(atMs));
  },
  watch: async (...keys) => {
    const tx = await redis.watch(...keys);
    let queued = 0;
    const q = async (fn: () => Promise<unknown>): Promise<void> => {
      queued += 1;
      await fn();
    };
    const wrapped: RedisTx = {
      multi: () => tx.multi(),
      set: (key, value, options) =>
        q(() =>
          tx.set(key, value, options?.expireAtMs !== undefined ? { expiration: new Date(options.expireAtMs) } : undefined)
        ),
      del: (...dels) => q(() => tx.del(...dels)),
      incrBy: (key, delta) => q(() => tx.incrBy(key, delta)),
      hSet: (key, values) => q(() => tx.hSet(key, values)),
      hDel: (key, fields) => q(() => tx.hDel(key, fields)),
      hIncrBy: (key, field, delta) => q(() => tx.hIncrBy(key, field, delta)),
      zAdd: (key, ...members) => q(() => tx.zAdd(key, ...members)),
      zRem: (key, members) => q(() => tx.zRem(key, members)),
      expireAt: (key, atMs) => q(() => tx.expire(key, secondsUntil(atMs))),
      exec: async () => {
        try {
          return classifyExec(await tx.exec(), queued);
        } catch (error) {
          if (isConflictError(error)) return 'conflict';
          throw error;
        }
      },
      discard: () => tx.discard(),
      unwatch: async () => {
        await tx.unwatch();
      },
    };
    return wrapped;
  },
};

const toAppPost = async (post: {
  id: string;
  createdAt: Date;
  title: string;
  removed: boolean;
  getPostData(): Promise<unknown>;
}): Promise<AppPost> => {
  let data: DailyPostData | null;
  try {
    data = parsePostData(await post.getPostData());
  } catch {
    data = null;
  }
  return {
    postId: post.id,
    createdAtMs: post.createdAt.getTime(),
    title: post.title,
    postData: data,
    removed: post.removed,
  };
};

let appAccount: { id: string; username: string } | undefined;
const appUser = async (): Promise<{ id: string; username: string } | undefined> => {
  if (!appAccount) {
    const user = await reddit.getAppUser();
    if (user) appAccount = { id: user.id, username: user.username };
  }
  return appAccount;
};

export const devvitReddit: RedditPort = {
  submitDailyPost: async ({ title, postData, textFallback }): Promise<CreatePostOutcome> => {
    try {
      const post = await reddit.submitCustomPost({
        subredditName: context.subredditName,
        title,
        entry: 'default',
        postData,
        textFallback: { text: textFallback },
      });
      return { kind: 'created', postId: post.id };
    } catch (error) {
      // Once the call has started, a failure cannot prove nothing was created.
      return { kind: 'unknown', message: error instanceof Error ? error.message.slice(0, 200) : 'create failed' };
    }
  },
  listRecentAppPosts: async (limit) => {
    const author = await appUser();
    const posts = await reddit.getNewPosts({ subredditName: context.subredditName, limit, pageSize: limit }).all();
    // Match by account ID or name: the live playtest did not list a fresh app
    // post when filtering by ID alone (lag or ID mismatch), and names are stable.
    const mine = posts.filter(
      (post) => !author || post.authorId === author.id || post.authorName === author.username
    );
    return Promise.all(mine.slice(0, limit).map(toAppPost));
  },
  getPost: async (postId) => {
    try {
      return await toAppPost(await reddit.getPostById(postId as `t3_${string}`));
    } catch {
      return null;
    }
  },
  isModerator: async (userId) => {
    try {
      const user = await reddit.getUserById(userId as `t2_${string}`);
      if (!user) return false;
      const mods = await reddit
        .getModerators({ subredditName: context.subredditName, username: user.username })
        .all();
      return mods.some((mod) => mod.id === userId);
    } catch {
      return false;
    }
  },
  displayName: async (userId) => {
    try {
      return (await reddit.getUserById(userId as `t2_${string}`))?.username ?? null;
    } catch {
      return null;
    }
  },
  submitComment: async (postId, text) => {
    const id = postId.startsWith('t3_') ? postId : `t3_${postId}`;
    await reddit.submitComment({ id: id as `t3_${string}`, text });
  },
};

export const devvitDeps: Deps = {
  realtime: {
    send: async (channel, message) => {
      await realtime.send(channel, message as never);
    },
  },
  redis: devvitRedis,
  reddit: devvitReddit,
  context: () => ({
    userId: context.userId,
    username: context.username,
    postId: context.postId,
    subredditName: context.subredditName,
    postData: context.postData,
    // Logged-out visitor ID from the signed request context; hashed into a guest seat only (D-046).
    loid: context.loid,
  }),
  clock: { now: () => Date.now() },
  ids: { randomId: () => randomBytes(18).toString('base64url') },
  log: { event: (entry) => console.log(JSON.stringify({ app: 'bb', ...entry })) },
  scheduler: {
    runOnce: (task, atMs, data) =>
      scheduler.runJob({ name: task, runAt: new Date(atMs), ...(data ? { data } : {}) }),
  },
};
