import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { Hono } from 'hono';
import type { RunStartResponse, StreakView } from '../../src/shared/contracts/api.ts';
import type { RedisPort } from '../../src/shared/contracts/platform.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { VERIFY_LEASE_MS, addDays, dayWindow, parseIso, type DayKey } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { checkRankingInvariants, excludePlayer } from '../../src/server/services/ranking.ts';
import { readStreak } from '../../src/server/services/streaks.ts';
import {
  TODAY,
  framesOf,
  seedDay,
  submissionBody,
  submit,
  world,
  type Seeded,
  type TranscriptName,
} from '../integration/ranking-support.ts';

/**
 * Random participation over up to three days by several players, an
 * optional exclusion, then one player's data deletion racing another
 * submission (possibly the deleted player's own run in progress), with
 * every Redis command delayed by a seeded random number of microtasks. The
 * ranking invariants must hold on every day, the deleted player must leave
 * nothing behind but the allowed abuse records, and everyone else's ranked
 * best must be untouched.
 */

const jittered = (redis: RedisPort, seed: number): RedisPort => {
  let state = seed >>> 0;
  const pause = async (): Promise<void> => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    for (let i = state % 4; i > 0; i -= 1) await Promise.resolve();
  };
  const port: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(redis)) {
    if (typeof value === 'function') {
      port[name] = async (...args: unknown[]) => {
        await pause();
        return (value as (...a: unknown[]) => Promise<unknown>)(...args);
      };
    }
  }
  port.watch = async (...keys: string[]) => {
    await pause();
    const tx = await redis.watch(...keys);
    return { ...tx, exec: async () => (await pause(), tx.exec()) };
  };
  return port as unknown as RedisPort;
};

const NAMES: (TranscriptName | null)[] = ['bridge', 'capacity', 'banking', 'finalTick', 'idle', null];
const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

const scenario = fc.record({
  dayCount: fc.integer({ min: 1, max: 3 }),
  plays: fc.array(fc.array(fc.constantFrom(...NAMES), { minLength: 3, maxLength: 3 }), { minLength: 2, maxLength: 4 }),
  target: fc.nat(),
  racer: fc.nat(),
  racerPlays: fc.constantFrom<TranscriptName>('bridge', 'banking', 'idle'),
  exclusion: fc.option(fc.record({ user: fc.nat(), day: fc.nat() }), { nil: null }),
  seed: fc.integer(),
});

describe('player data deletion under random participation (property)', () => {
  it('keeps every ranking invariant and removes only the deleted player', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ dayCount, plays, target, racer, racerPlays, exclusion, seed }) => {
        const days: DayKey[] = Array.from({ length: dayCount }, (_, i) => addDays(TODAY, i - dayCount + 1));
        const w = await world(dayWindow(days[0]!).opensAt + 12 * 3_600_000);
        const redis = jittered(w.p.redis, seed);
        const deps = { ...w.p, redis };
        const users = plays.map((_, i) => `t2_p${i}`);
        const posts = new Map<DayKey, Seeded>([[days[0]!, w.today]]);
        const appOf = (userId: string, post: Seeded): Hono =>
          createApp({ ...deps, context: () => ({ ...w.p.context(), postId: post.postId, postData: post.postData, userId, username: userId }) });
        const accepted = new Map<string, number>();
        const record = (userId: string, day: DayKey, score: number): void => {
          const key = `${userId}|${day}`;
          accepted.set(key, Math.max(accepted.get(key) ?? -1, score));
        };

        for (const [k, day] of days.entries()) {
          if (!posts.has(day)) posts.set(day, await seedDay(w.p, day));
          w.p.clock.set(dayWindow(day).opensAt + 12 * 3_600_000);
          for (const [u, userId] of users.entries()) {
            const name = plays[u]![k];
            if (!name) continue;
            const app = appOf(userId, posts.get(day)!);
            const start = await app.request('/api/runs/start', { method: 'POST', body: '{}' });
            const run = (await start.json()) as RunStartResponse;
            w.p.clock.set(ms(run.finishAt));
            const reply = await submit(app, submissionBody(run, framesOf(name)));
            assert.equal(reply.status, 200, JSON.stringify(reply.body));
            record(userId, day, reply.body.score);
          }
        }
        const lastDay = days.at(-1)!;
        const last = posts.get(lastDay)!;
        const victim = users[target % users.length]!;
        if (exclusion) await excludePlayer(deps, days[exclusion.day % days.length]!, users[exclusion.user % users.length]!, 'review', 't2_mod');

        // A run in progress that finishes while the deletion runs.
        const racerId = users[racer % users.length]!;
        const racerApp = appOf(racerId, last);
        const started = await racerApp.request('/api/runs/start', { method: 'POST', body: '{}' });
        const racerRun = started.status === 200 ? ((await started.json()) as RunStartResponse) : null;
        if (racerRun) w.p.clock.set(ms(racerRun.finishAt));
        const victimApp = appOf(victim, last);
        const racerBody = racerRun ? submissionBody(racerRun, framesOf(racerPlays)) : null;
        const [deletion, raced] = await Promise.all([
          victimApp.request('/api/profile/delete', { method: 'POST', body: '{"confirm":"DELETE"}' }),
          racerBody ? submit(racerApp, racerBody) : Promise.resolve(null),
        ]);
        assert.equal(deletion.status, 200, await deletion.clone().text());
        assert.deepEqual(await deletion.json(), { deleted: true, pendingCleanup: false });
        let settled = raced;
        for (let attempt = 0; racerBody && settled?.status === 503 && attempt < 3; attempt += 1) {
          w.p.clock.advance(VERIFY_LEASE_MS);
          settled = await submit(racerApp, racerBody);
        }
        if (settled && racerId !== victim) {
          if (settled.status === 200) record(racerId, lastDay, settled.body.score);
          else assert.equal(settled.body.code, 'CONFLICT', 'only an exclusion refuses the racer');
        }
        if (racerId === victim && settled) assert.notEqual(settled.status, 200, "the deleted player's run cannot land afterwards");

        // Invariants on every day; nothing left of the victim but allowed abuse records.
        for (const day of days) assert.deepEqual((await checkRankingInvariants(w.p, day)).problems, [], day);
        const leftovers = w.p.redis.controls.keys().filter((key) => key.includes(victim) && !key.includes(':rate:'));
        assert.deepEqual(leftovers, []);
        const indexLeft = (await w.p.redis.zRange(Keys.expiryIndex(), 0, -1)).filter(
          (row) => row.member.includes(victim) && !row.member.includes(':rate:')
        );
        assert.deepEqual(indexLeft, []);
        assert.deepEqual(await readStreak(w.p, victim, lastDay), { current: 0, longest: 0 } satisfies StreakView);

        // Everyone else keeps exactly their best (unless excluded).
        for (const userId of users.filter((u) => u !== victim)) {
          for (const day of days) {
            const best = accepted.get(`${userId}|${day}`);
            const excludedRecord = await w.p.redis.hGet(Keys.exclusions(day), userId);
            const ranked = await w.p.redis.zScore(Keys.leaderboard(day), userId);
            assert.equal(ranked, best === undefined || excludedRecord !== undefined ? undefined : best, `${userId} ${day}`);
          }
        }
      }),
      { numRuns: 25 }
    );
  });
});
