import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { Hono } from 'hono';
import type { RunStartResponse } from '../../src/shared/contracts/api.ts';
import type { RedisPort } from '../../src/shared/contracts/platform.ts';
import { Keys, type ProfileRecord } from '../../src/shared/contracts/storage.ts';
import { VERIFY_LEASE_MS, parseIso } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { checkRankingInvariants, excludePlayer, restorePlayer } from '../../src/server/services/ranking.ts';
import {
  TODAY,
  framesOf,
  submissionBody,
  submit,
  world,
  type TranscriptName,
  type World,
} from '../integration/ranking-support.ts';

/**
 * Random interleavings of concurrent ranked submissions from several players,
 * byte-identical duplicate retries and concurrent moderator exclusions and
 * restores. Every Redis command and EXEC is delayed by a seeded random number
 * of microtasks, so transactions interleave differently on every run. The
 * ranking invariants must always hold, and each player's ranked best must be
 * exactly the highest score the server accepted for them.
 */

/** A Redis port whose every command (and EXEC) first yields 0-3 microtasks, chosen by a seeded LCG. */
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
    return {
      ...tx,
      exec: async () => {
        await pause();
        return tx.exec();
      },
    };
  };
  return port as unknown as RedisPort;
};

const NAMES: TranscriptName[] = ['bridge', 'capacity', 'banking', 'finalTick', 'insufficient', 'idle'];
const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

const scenario = fc.record({
  plays: fc.array(fc.array(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 3 }), { minLength: 2, maxLength: 4 }),
  copies: fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 12, maxLength: 12 }),
  moderation: fc.array(
    fc.record({ round: fc.integer({ min: 0, max: 2 }), user: fc.integer({ min: 0, max: 3 }), restore: fc.boolean() }),
    { maxLength: 3 }
  ),
  seed: fc.integer(),
});

describe('ranking under concurrent interleavings (property)', () => {
  it('always keeps best records, ranking set, histogram and participation consistent', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ plays, copies, moderation, seed }) => {
        const w: World = await world();
        const redis = jittered(w.p.redis, seed);
        const deps = { ...w.p, redis };
        const users = plays.map((_, i) => `t2_p${i}`);
        const apps: Hono[] = users.map((userId) =>
          createApp({
            ...deps,
            context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: userId }),
          })
        );
        const accepted = new Map<string, number[]>();
        let copyIndex = 0;

        for (let round = 0; round < 3; round += 1) {
          const playing = users.map((_, i) => i).filter((i) => plays[i]![round] !== undefined);
          if (playing.length === 0) continue;
          const runs = new Map<number, RunStartResponse>();
          for (const i of playing) {
            const res = await apps[i]!.request('/api/runs/start', { method: 'POST', body: '{}' });
            assert.equal(res.status, 200, await res.clone().text());
            runs.set(i, (await res.json()) as RunStartResponse);
          }
          w.p.clock.set(Math.max(...[...runs.values()].map((r) => ms(r.finishAt))));

          const bodies = new Map(playing.map((i) => [i, submissionBody(runs.get(i)!, framesOf(plays[i]![round]!))]));
          const jobs: Promise<unknown>[] = [];
          for (const i of playing) {
            const count = copies[copyIndex++ % copies.length]!;
            for (let c = 0; c < count; c += 1) jobs.push(submit(apps[i]!, bodies.get(i)!));
          }
          for (const action of moderation.filter((m) => m.round === round)) {
            const userId = users[action.user % users.length]!;
            jobs.push(action.restore ? restorePlayer(deps, TODAY, userId, 't2_mod') : excludePlayer(deps, TODAY, userId, 'review', 't2_mod'));
          }
          await Promise.all(jobs);

          // Clients retry until each run settles, waiting out any live lease.
          for (const i of playing) {
            let reply = await submit(apps[i]!, bodies.get(i)!);
            for (let attempt = 0; reply.status === 503 && attempt < 3; attempt += 1) {
              w.p.clock.advance(VERIFY_LEASE_MS);
              reply = await submit(apps[i]!, bodies.get(i)!);
            }
            if (reply.status === 200) {
              assert.equal(reply.body.runId, runs.get(i)!.runId);
              accepted.set(users[i]!, [...(accepted.get(users[i]!) ?? []), reply.body.score]);
            } else {
              assert.equal(reply.body.code, 'CONFLICT', `only an exclusion may refuse a timely run: ${JSON.stringify(reply.body)}`);
            }
          }
          w.p.clock.advance(1_000);
        }

        const report = await checkRankingInvariants(w.p, TODAY);
        assert.deepEqual(report.problems, []);
        let ranked = 0;
        for (const userId of users) {
          const scores = accepted.get(userId) ?? [];
          const excluded = JSON.parse((await w.p.redis.hGet(Keys.exclusions(TODAY), userId)) ?? 'null') as {
            restoredAt: number | null;
          } | null;
          const active = excluded !== null && excluded.restoredAt === null;
          const lb = await w.p.redis.zScore(Keys.leaderboard(TODAY), userId);
          const bestRecord = JSON.parse((await w.p.redis.get(Keys.best(TODAY, userId))) ?? 'null') as { score: number } | null;
          if (scores.length === 0) {
            assert.equal(lb, undefined);
            assert.equal(bestRecord, null);
            continue;
          }
          assert.equal(bestRecord?.score, Math.max(...scores), 'the best record is the highest accepted score');
          assert.equal(lb, active ? undefined : Math.max(...scores));
          if (!active) ranked += 1;
          const profile = JSON.parse((await w.p.redis.get(Keys.profile(userId))) ?? '{}') as ProfileRecord;
          assert.deepEqual(profile.days, [TODAY], 'participation is recorded exactly once');
        }
        assert.equal(report.participants, ranked);
      }),
      { numRuns: 30 }
    );
  });
});
