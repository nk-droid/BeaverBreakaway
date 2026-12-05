import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiError, BootstrapResponse, LeaderboardResponse } from '../../src/shared/contracts/api.ts';
import { Keys, Retention } from '../../src/shared/contracts/storage.ts';
import { addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { standInName, standInSeed } from '../../src/server/services/names.ts';
import { readModRankings } from '../../src/server/services/moderation.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import { readStanding } from '../../src/server/services/standing.ts';
import {
  NOON,
  TODAY,
  YESTERDAY,
  call,
  playRun,
  seedDay,
  visit,
  world,
  type TranscriptName,
  type World,
} from './ranking-support.ts';

const board = async (w: World, query = '') => call<LeaderboardResponse & ApiError>(w.app, 'GET', `/api/leaderboard${query}`);

/** Each user in turn plays one ranked run with the given transcript. */
const play = async (w: World, entries: [string, TranscriptName][]): Promise<void> => {
  for (const [userId, name] of entries) {
    visit(w.p, w.today, userId);
    const { reply } = await playRun(w, name);
    assert.equal(reply.status, 200, `${userId}: ${JSON.stringify(reply.body)}`);
  }
};

describe('best scores (L01)', () => {
  it('keeps 12 when a later run scores 9, and never sums retries', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    const first = await playRun(w, 'capacity');
    const second = await playRun(w, 'banking');
    assert.deepEqual([first.reply.body.improved, first.reply.body.personalBest], [true, 12]);
    assert.deepEqual(
      [second.reply.body.score, second.reply.body.improved, second.reply.body.personalBest],
      [9, false, 12]
    );
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 12);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '12': '1' });
    const third = await playRun(w, 'bridge');
    assert.deepEqual([third.reply.body.improved, third.reply.body.personalBest], [true, 15]);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '12': '0', '15': '1' });
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });

  it('counts a repeated equal score once (L05)', async () => {
    const w = await world();
    await play(w, [
      ['t2_alice', 'idle'],
      ['t2_alice', 'idle'],
    ]);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '0': '1' });
    const profile = JSON.parse((await w.p.redis.get(Keys.profile('t2_alice'))) ?? '{}') as { days: string[] };
    assert.deepEqual(profile.days, [TODAY]);
    assert.equal((await board(w)).body.participants, 1);
  });
});

describe('GET /api/leaderboard: shared competition ranks', () => {
  it('ranks tied scores together: 15, 15, 12 display as 1, 1, 3 (L04)', async () => {
    const w = await world();
    w.p.reddit.names.set('t2_a', 'Ada').set('t2_b', 'Bea').set('t2_c', 'Cy');
    await play(w, [
      ['t2_a', 'bridge'],
      ['t2_b', 'bridge'],
      ['t2_c', 'capacity'],
    ]);
    visit(w.p, w.today, 't2_c');
    const res = await board(w);
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.rows.map((r) => [r.rank, r.score]),
      [
        [1, 15],
        [1, 15],
        [3, 12],
      ]
    );
    assert.deepEqual(res.body.rows.map((r) => r.displayName).sort(), ['Ada', 'Bea', 'Cy']);
    assert.deepEqual(res.body.rows.filter((r) => r.isMe).map((r) => r.displayName), ['Cy']);
    assert.deepEqual(
      { ...res.body, rows: [], generatedAt: '' },
      {
        dayKey: TODAY,
        challengeId: w.today.manifest.challengeId,
        competition: 'OPEN',
        participants: 3,
        page: 1,
        pageSize: 25,
        pages: 1,
        rows: [],
        me: { rank: 3, score: 12 },
        generatedAt: '',
        previousDay: null,
      } satisfies LeaderboardResponse
    );
  });

  it('keeps shared ranks correct across page boundaries (L09)', async () => {
    const w = await world();
    const entries: [string, TranscriptName][] = [];
    for (let i = 0; i < 3; i += 1) entries.push([`t2_top${i}`, 'bridge']);
    for (let i = 0; i < 27; i += 1) entries.push([`t2_mid${String(i).padStart(2, '0')}`, 'capacity']);
    entries.push(['t2_last', 'banking']);
    await play(w, entries);
    visit(w.p, w.today, 't2_last');
    const page1 = await board(w, '?page=1');
    const page2 = await board(w, '?page=2');
    assert.deepEqual([page1.body.participants, page1.body.pages, page1.body.rows.length, page2.body.rows.length], [31, 2, 25, 6]);
    assert.deepEqual(page1.body.rows.map((r) => r.rank), [1, 1, 1, ...Array<number>(22).fill(4)]);
    assert.deepEqual(page2.body.rows.map((r) => r.rank), [4, 4, 4, 4, 4, 31]);
    assert.deepEqual(page2.body.me, { rank: 31, score: 9 });
    assert.equal(page2.body.rows.at(-1)?.isMe, true);
    const beyond = await board(w, '?page=3');
    assert.deepEqual([beyond.status, beyond.body.rows, beyond.body.pages], [200, [], 2]);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });

  it('shows a stand-in name when an account cannot be resolved, never a raw ID (L07, D-045)', async () => {
    const w = await world();
    w.p.reddit.names.set('t2_named', 'Named');
    await play(w, [
      ['t2_named', 'bridge'],
      ['t2_deleted', 'capacity'],
      ['t2_flaky', 'banking'],
    ]);
    const displayName = w.p.reddit.displayName;
    w.p.reddit.displayName = async (userId) => {
      if (userId === 't2_flaky') throw new Error('lookup failed');
      return displayName(userId);
    };
    visit(w.p, w.today);
    const res = await board(w);
    assert.deepEqual(
      res.body.rows.map((r) => [r.displayName, r.score]),
      [
        ['Named', 15],
        [standInName(TODAY, 't2_deleted'), 12],
        [standInName(TODAY, 't2_flaky'), 9],
      ]
    );
    for (const row of res.body.rows.slice(1)) assert.match(row.displayName, /^[A-Z][a-z]+ [A-Z][a-z]+$/, 'a friendly "Adjective Animal" stand-in');
    assert.equal(res.body.me, null, 'logged out: no own row');
    assert.ok(!JSON.stringify(res.body).includes('t2_'), 'no user ID leaks');
    // The same account the same day keeps its stand-in; another day it gets a different seed.
    assert.equal((await board(w)).body.rows[1]?.displayName, standInName(TODAY, 't2_deleted'));
    assert.notEqual(standInSeed(TODAY, 't2_deleted'), standInSeed(YESTERDAY, 't2_deleted'), 'seeded per day, so days are not linked');
    assert.doesNotMatch(standInSeed(TODAY, 't2_deleted'), /t2_/, 'the seed is a hash, not the ID');
    // Moderators see the same stand-in, marked as one, so a reported row can be matched.
    assert.deepEqual(
      (await readModRankings(w.p, TODAY, 1)).rows.map((r) => r.displayName),
      ['Named', `${standInName(TODAY, 't2_deleted')} (name unavailable)`, `${standInName(TODAY, 't2_flaky')} (name unavailable)`]
    );
  });

  it('validates page and day (D-025)', async () => {
    const w = await world();
    visit(w.p, w.today);
    for (const query of ['?page=0', '?page=-1', '?page=1.5', '?page=abc', '?page=99999999', '?day=2026-13-01', '?day=yesterday']) {
      const res = await board(w, query);
      assert.deepEqual([res.status, res.body.code], [400, 'INPUT_INVALID'], query);
    }
    assert.equal((await board(w, `?day=${TODAY}`)).status, 200);
    assert.equal((await board(w, `?day=${addDays(TODAY, 1)}`)).body.code, 'INPUT_INVALID', 'never a later day');
    assert.equal((await board(w, `?day=${addDays(TODAY, -2)}`)).body.code, 'INPUT_INVALID', 'never a day without a frozen challenge');
  });

  it("reads an earlier frozen day's board read-only through day=, and links it as previousDay", async () => {
    const w = await world(dayWindow(YESTERDAY).opensAt + 6 * 3_600_000);
    const yesterday = w.today;
    await play(w, [['t2_old', 'capacity']]);
    w.p.clock.set(NOON);
    const today = await seedDay(w.p, TODAY);
    const current: World = { ...w, today };
    await play(current, [['t2_new', 'banking']]);

    visit(w.p, today);
    const todays = await board(current);
    assert.deepEqual([todays.body.dayKey, todays.body.previousDay, todays.body.rows.map((r) => r.score)], [TODAY, YESTERDAY, [9]]);
    const history = await board(current, `?day=${YESTERDAY}`);
    assert.deepEqual(
      [history.body.dayKey, history.body.challengeId, history.body.competition, history.body.rows.map((r) => r.score)],
      [YESTERDAY, yesterday.manifest.challengeId, 'FINAL', [12]]
    );
    assert.equal(history.body.previousDay, null);
    visit(w.p, yesterday);
    assert.equal((await board(w, `?day=${TODAY}`)).body.code, 'INPUT_INVALID', "an old post cannot browse a later day");
  });

  it('refuses a post without a canonical challenge', async () => {
    const w = await world();
    visit(w.p, { postId: 't3_lookalike', postData: w.today.postData });
    const res = await board(w);
    assert.deepEqual([res.status, res.body.code], [404, 'CHALLENGE_UNAVAILABLE']);
  });

  it('reports a voided competition', async () => {
    const w = await world();
    await play(w, [['t2_a', 'capacity']]);
    const record = JSON.parse((await w.p.redis.get(Keys.challenge(w.today.manifest.challengeId))) ?? '{}') as object;
    await w.p.redis.set(
      Keys.challenge(w.today.manifest.challengeId),
      JSON.stringify({ ...record, voided: { reason: 'defect', by: 't2_mod', at: NOON } })
    );
    visit(w.p, w.today);
    assert.equal((await board(w)).body.competition, 'VOID');
  });
});

describe('standing and retention', () => {
  it('feeds bootstrap the caller best, shared rank and participant count', async () => {
    const w = await world();
    await play(w, [
      ['t2_a', 'bridge'],
      ['t2_b', 'bridge'],
      ['t2_c', 'banking'],
    ]);
    assert.deepEqual(await readStanding(w.p, TODAY, 't2_c'), { best: 9, rank: 3, participants: 3 });
    assert.deepEqual(await readStanding(w.p, TODAY, 't2_b'), { best: 15, rank: 1, participants: 3 });
    assert.deepEqual(await readStanding(w.p, TODAY, 't2_nobody'), { best: null, rank: null, participants: 3 });
    assert.deepEqual(await readStanding(w.p, TODAY, undefined), { best: null, rank: null, participants: 3 });
    visit(w.p, w.today, 't2_c');
    const boot = await call<BootstrapResponse>(w.app, 'GET', '/api/bootstrap');
    assert.deepEqual([boot.body.player.best, boot.body.player.rank, boot.body.challenge?.competition.participants], [9, 3, 3]);
  });

  it('keeps the original absolute expiry after repeated updates (L10)', async () => {
    const w = await world();
    const deadline = dayWindow(TODAY).closesAt + Retention.leaderboardAfterCloseMs;
    visit(w.p, w.today, 't2_alice');
    await playRun(w, 'banking');
    w.p.clock.advance(3_600_000);
    await playRun(w, 'capacity');
    w.p.clock.advance(3_600_000);
    await playRun(w, 'bridge');
    for (const key of [Keys.leaderboard(TODAY), Keys.buckets(TODAY), Keys.best(TODAY, 't2_alice')]) {
      assert.equal(w.p.redis.controls.ttlOf(key), deadline, key);
      assert.equal(await w.p.redis.zScore(Keys.expiryIndex(), key), deadline);
    }
    assert.equal(Retention.leaderboardAfterCloseMs, Retention.bestAfterCloseMs);
    w.p.clock.set(deadline);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
  });
});
