import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LeaderboardResponse } from '../../src/shared/contracts/api.ts';
import { Keys, type BestRecord, type ExclusionRecord } from '../../src/shared/contracts/storage.ts';
import {
  checkRankingInvariants,
  excludePlayer,
  restorePlayer,
} from '../../src/server/services/ranking.ts';
import {
  NOON,
  TODAY,
  call,
  framesOf,
  playRun,
  startRun,
  storedRun,
  submissionBody,
  submit,
  visit,
  world,
  type TranscriptName,
  type World,
} from './ranking-support.ts';

const MOD = 't2_mod';

const play = async (w: World, entries: [string, TranscriptName][]): Promise<void> => {
  for (const [userId, name] of entries) {
    visit(w.p, w.today, userId);
    const { reply } = await playRun(w, name);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
};

const ranks = async (w: World): Promise<[string, number, number][]> => {
  visit(w.p, w.today);
  const res = await call<LeaderboardResponse>(w.app, 'GET', '/api/leaderboard');
  return res.body.rows.map((r) => [r.displayName, r.rank, r.score]);
};

const expectConsistent = async (w: World): Promise<void> => {
  const report = await checkRankingInvariants(w.p, TODAY);
  assert.deepEqual(report.problems, []);
};

describe('moderator exclusion and restore (L06)', () => {
  it('removes and later reinstates a ranked best, keeping ranking, best record and buckets consistent', async () => {
    const w = await world();
    w.p.reddit.names.set('t2_a', 'A').set('t2_b', 'B').set('t2_c', 'C');
    await play(w, [
      ['t2_a', 'bridge'],
      ['t2_b', 'capacity'],
      ['t2_c', 'banking'],
    ]);
    assert.deepEqual(await ranks(w), [
      ['A', 1, 15],
      ['B', 2, 12],
      ['C', 3, 9],
    ]);

    assert.deepEqual(await excludePlayer(w.p, TODAY, 't2_a', 'replay review', MOD), { status: 'excluded', removedScore: 15 });
    assert.deepEqual(await ranks(w), [
      ['B', 1, 12],
      ['C', 2, 9],
    ]);
    const best = JSON.parse((await w.p.redis.get(Keys.best(TODAY, 't2_a'))) ?? 'null') as BestRecord;
    assert.deepEqual([best.score, best.excluded], [15, true], 'the best is retained privately');
    const record = JSON.parse((await w.p.redis.hGet(Keys.exclusions(TODAY), 't2_a')) ?? 'null') as ExclusionRecord;
    assert.deepEqual(record, { reason: 'replay review', by: MOD, at: NOON + 3 * 63_000, restoredAt: null });
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '15': '0', '12': '1', '9': '1' });
    await expectConsistent(w);

    assert.deepEqual(await excludePlayer(w.p, TODAY, 't2_a', 'again', MOD), { status: 'already-excluded', removedScore: null });
    await expectConsistent(w);

    w.p.clock.advance(1_000);
    assert.deepEqual(await restorePlayer(w.p, TODAY, 't2_a', MOD), { status: 'restored', restoredScore: 15 });
    assert.deepEqual(await ranks(w), [
      ['A', 1, 15],
      ['B', 2, 12],
      ['C', 3, 9],
    ]);
    const restored = JSON.parse((await w.p.redis.hGet(Keys.exclusions(TODAY), 't2_a')) ?? 'null') as ExclusionRecord;
    assert.deepEqual([restored.reason, restored.restoredAt], ['replay review', NOON + 3 * 63_000 + 1_000]);
    assert.deepEqual(await restorePlayer(w.p, TODAY, 't2_a', MOD), { status: 'not-excluded', restoredScore: null });
    await expectConsistent(w);
  });

  it('refuses further ranked submissions neutrally and changes no ranking or participation', async () => {
    const w = await world();
    await play(w, [['t2_a', 'capacity']]);
    await excludePlayer(w.p, TODAY, 't2_a', 'reason stays private', MOD);
    visit(w.p, w.today, 't2_a');
    const { run, reply } = await playRun(w, 'bridge');
    assert.equal(reply.status, 409);
    assert.deepEqual(reply.body, {
      code: 'CONFLICT',
      message: "This round can't be added to this day's rankings.",
      retryable: false,
    });
    assert.ok(!/cheat|exclu|ban|moderat|reason/i.test(reply.body.message), 'nobody is labelled');
    assert.equal((await storedRun(w.p, run.runId)).state, 'REJECTED');
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), undefined);
    assert.equal(JSON.parse((await w.p.redis.get(Keys.best(TODAY, 't2_a'))) ?? 'null').score, 12, 'the retained best is untouched');
    assert.equal(await w.p.redis.get(Keys.active('t2_a')), undefined);
    await expectConsistent(w);
  });

  it('excludes a player who has no best yet, then restores nothing', async () => {
    const w = await world();
    assert.deepEqual(await excludePlayer(w.p, TODAY, 't2_new', 'pre-emptive', MOD), { status: 'excluded', removedScore: null });
    visit(w.p, w.today, 't2_new');
    assert.equal((await playRun(w, 'banking')).reply.body.code, 'CONFLICT');
    assert.equal(await w.p.redis.get(Keys.profile('t2_new')), undefined);
    assert.deepEqual(await restorePlayer(w.p, TODAY, 't2_new', MOD), { status: 'restored', restoredScore: null });
    assert.equal((await playRun(w, 'banking')).reply.status, 200, 'ranked play resumes after the restore');
    await expectConsistent(w);
  });

  it('rejects a verification that an exclusion overtakes mid-flight', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_a');
    const run = await startRun(w.app);
    w.p.clock.set(Date.parse(run.finishAt));
    const watch = w.p.redis.watch;
    let excluded = false;
    w.p.redis.watch = async (...keys) => {
      const tx = await watch(...keys);
      if (!excluded && keys.includes(Keys.exclusions(TODAY))) {
        excluded = true;
        w.p.redis.watch = watch;
        await excludePlayer(w.p, TODAY, 't2_a', 'raced', MOD);
      }
      return tx;
    };
    const res = await submit(w.app, submissionBody(run, framesOf('bridge')));
    assert.equal(res.body.code, 'CONFLICT');
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    await expectConsistent(w);
  });

  it('validates its arguments', async () => {
    const w = await world();
    await assert.rejects(excludePlayer(w.p, 'today', 't2_a', 'r', MOD));
    await assert.rejects(restorePlayer(w.p, TODAY, '', MOD));
  });
});

describe('checkRankingInvariants', () => {
  it('reports drift between best records, ranking set and histogram without naming players', async () => {
    const w = await world();
    await play(w, [
      ['t2_a', 'bridge'],
      ['t2_b', 'capacity'],
    ]);
    await expectConsistent(w);
    await w.p.redis.hIncrBy(Keys.buckets(TODAY), '12', 1);
    await w.p.redis.zAdd(Keys.leaderboard(TODAY), { member: 't2_ghost', score: 3 });
    await w.p.redis.hIncrBy(Keys.buckets(TODAY), '1', -1);
    const report = await checkRankingInvariants(w.p, TODAY);
    assert.equal(report.ok, false);
    assert.equal(report.participants, 3);
    assert.ok(report.problems.some((p) => p.includes('no best record')));
    assert.ok(report.problems.some((p) => p.includes('negative count')));
    assert.ok(report.problems.some((p) => p.startsWith('bucket 12 counts 2')));
    assert.ok(!JSON.stringify(report).includes('t2_'), 'no user IDs in the report');
  });
});
