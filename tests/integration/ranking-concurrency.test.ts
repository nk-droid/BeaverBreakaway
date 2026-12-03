import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { hashInputFrames, type RunStartResponse } from '../../src/shared/contracts/api.ts';
import type { RedisPort, RedisTx } from '../../src/shared/contracts/platform.ts';
import { Keys, type ProfileRecord, type RunRecord } from '../../src/shared/contracts/storage.ts';
import { parseIso, runWindow } from '../../src/shared/contracts/time.ts';
import { replayRun } from '../../src/shared/game/index.ts';
import { createApp } from '../../src/server/app.ts';
import { acceptVerifiedRun, checkRankingInvariants } from '../../src/server/services/ranking.ts';
import { putRun } from '../../src/server/storage/index.ts';
import {
  NOON,
  TODAY,
  framesOf,
  startRun,
  submissionBody,
  submit,
  visit,
  world,
  type TranscriptName,
  type World,
} from './ranking-support.ts';

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

/** Counts EXEC outcomes on a Redis port. */
const countingRedis = (redis: RedisPort): { port: RedisPort; conflicts: () => number; commits: () => number } => {
  let conflicts = 0;
  let commits = 0;
  const port: RedisPort = {
    ...redis,
    watch: async (...keys) => {
      const tx = await redis.watch(...keys);
      const counted: RedisTx = {
        ...tx,
        exec: async () => {
          const outcome = await tx.exec();
          if (outcome === 'conflict') conflicts += 1;
          else commits += 1;
          return outcome;
        },
      };
      return counted;
    },
  };
  return { port, conflicts: () => conflicts, commits: () => commits };
};

/** One app per user, so concurrent requests each carry their own trusted identity. */
const appFor = (w: World, userId: string, redis: RedisPort = w.p.redis): Hono =>
  createApp({
    ...w.p,
    redis,
    context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: userId }),
  });

describe('duplicate acceptance races (L03)', () => {
  it('settles concurrent identical submissions exactly once', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const run = await startRun(w.app);
    w.p.clock.set(ms(run.finishAt));
    const body = submissionBody(run, framesOf('capacity'));
    const replies = await Promise.all(Array.from({ length: 5 }, () => submit(w.app, body)));
    const ok = replies.filter((r) => r.status === 200);
    const busy = replies.filter((r) => r.status === 503);
    assert.equal(ok.length + busy.length, 5);
    assert.ok(ok.length >= 1);
    assert.ok(busy.every((r) => r.body.code === 'VERIFICATION_BUSY' && r.body.retryable));
    // Clients retry byte-identically and all get the one stored receipt.
    const retried = await Promise.all(Array.from({ length: 5 }, () => submit(w.app, body)));
    const receipts = [...ok, ...retried].map((r) => JSON.stringify(r.body));
    assert.equal(new Set(receipts).size, 1);
    assert.equal(w.p.log.entries.filter((e) => e.action === 'run.submit' && e.status === 'ok').length, 1);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '12': '1' });
    const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_alice'))) ?? '{}') as ProfileRecord;
    assert.deepEqual(profile.days, [TODAY]);
    assert.equal(await w.p.redis.get(Keys.replayCount(TODAY)), '1');
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });
});

describe('concurrent improvements for one player (L02)', () => {
  /** Two VERIFYING runs of the same player, as if both were claimed at once. */
  const claimedRuns = async (w: World, names: TranscriptName[]) => {
    const claimed: { run: RunRecord; summary: ReturnType<typeof summaryOf> }[] = [];
    for (const [i, name] of names.entries()) {
      const issuedAt = NOON - 120_000 + i;
      const window = runWindow(issuedAt);
      const frames = framesOf(name);
      const run: RunRecord = {
        runId: `run0000000000000000000${i}`,
        userId: 't2_alice',
        postId: w.today.postId,
        dayKey: TODAY,
        challengeId: w.today.manifest.challengeId,
        contentHash: w.today.manifest.contentHash,
        rulesVersion: 'bb-rules-1',
        issuedAt,
        ...window,
        state: 'VERIFYING',
        firstReceivedAt: window.finishAt,
        inputHash: hashInputFrames(frames),
        leaseOwner: `owner${i}`,
        leaseExpiresAt: window.finishAt + 10_000,
        receipt: null,
        error: null,
      };
      await putRun(w.p.redis, run);
      claimed.push({ run, summary: summaryOf(w, name) });
    }
    w.p.clock.set(NOON - 120_000 + 63_000 + 5_000);
    return claimed;
  };
  const summaryOf = (w: World, name: TranscriptName) => {
    const result = replayRun(w.today.manifest, framesOf(name));
    if (!result.ok) throw new Error('fixture failed to replay');
    return result.summary;
  };

  for (const order of [
    ['capacity', 'bridge'],
    ['bridge', 'capacity'],
  ] as TranscriptName[][]) {
    it(`ends at the higher best whichever lands first (${order.join(' then ')})`, async () => {
      const w = await world();
      const claimed = await claimedRuns(w, order);
      const counting = countingRedis(w.p.redis);
      const deps = { ...w.p, redis: counting.port };
      const results = await Promise.all(claimed.map(({ run, summary }) => acceptVerifiedRun(deps, run, summary)));
      assert.ok(results.every((r) => r.status === 'committed' && r.value.kind === 'accepted'));
      assert.ok(counting.conflicts() >= 1, 'the two acceptances really raced on the best record');
      assert.equal(counting.commits(), 2);
      assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 15);
      assert.equal(JSON.parse((await w.p.redis.get(Keys.best(TODAY, 't2_alice'))) ?? '{}').score, 15);
      const counts = await w.p.redis.hGetAll(Keys.buckets(TODAY));
      assert.equal(counts['15'], '1');
      assert.ok(counts['12'] === undefined || counts['12'] === '0');
      const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_alice'))) ?? '{}') as ProfileRecord;
      assert.deepEqual(profile.days, [TODAY]);
      assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    });
  }
});

describe('different players (L08)', () => {
  it('accept concurrently without any shared watched-key conflicts', async () => {
    const w = await world();
    const counting = countingRedis(w.p.redis);
    const users = ['t2_a', 't2_b', 't2_c', 't2_d', 't2_e', 't2_f'];
    const names: TranscriptName[] = ['bridge', 'capacity', 'banking', 'finalTick', 'insufficient', 'idle'];
    const apps = users.map((userId) => appFor(w, userId, counting.port));
    const runs: RunStartResponse[] = await Promise.all(apps.map((app) => startRun(app)));
    w.p.clock.set(Math.max(...runs.map((r) => ms(r.finishAt))));
    const replies = await Promise.all(apps.map((app, i) => submit(app, submissionBody(runs[i]!, framesOf(names[i]!)))));
    assert.deepEqual(replies.map((r) => r.status), users.map(() => 200));
    assert.deepEqual(replies.map((r) => r.body.score), [15, 12, 9, 2, 2, 0]);
    assert.equal(counting.conflicts(), 0, 'no WATCH conflicts between different players');
    const report = await checkRankingInvariants(w.p, TODAY);
    assert.deepEqual([report.ok, report.participants], [true, 6]);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '15': '1', '12': '1', '9': '1', '2': '2', '0': '1' });
  });
});
