import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hashInputFrames, type LeaderboardResponse } from '../../src/shared/contracts/api.ts';
import { Keys, type BestRecord, type ProfileRecord } from '../../src/shared/contracts/storage.ts';
import { addDays, dayWindow, parseIso } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform } from '../../src/server/platform/fakes.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import {
  TODAY,
  call,
  framesOf,
  seedDay,
  startRun,
  storedRun,
  submissionBody,
  submit,
  visit,
  world,
} from './ranking-support.ts';

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;
const TOMORROW = addDays(TODAY, 1);
const { closesAt, finalizesAt } = dayWindow(TODAY);

/** Alice starts a run on TODAY's post at `issuedAt`. */
const runAt = async (issuedAt: number) => {
  const w = await world(issuedAt);
  visit(w.p, w.today, 't2_alice');
  const run = await startRun(w.app);
  return { w, run, body: submissionBody(run, framesOf('banking')) };
};

describe('submission window: finishAt and submitBy both inclusive', () => {
  it('is too early 1 ms before finishAt and accepted exactly at finishAt', async () => {
    const { w, run, body } = await runAt(closesAt - 10 * 60_000);
    w.p.clock.set(ms(run.finishAt) - 1);
    const early = await submit(w.app, body);
    assert.deepEqual([early.status, early.body.code, early.body.retryAfterMs], [425, 'RUN_TOO_EARLY', 1]);
    w.p.clock.set(ms(run.finishAt));
    assert.equal((await submit(w.app, body)).status, 200);
  });

  it('accepts a first receipt exactly at submitBy', async () => {
    const { w, run, body } = await runAt(closesAt - 10 * 60_000);
    w.p.clock.set(ms(run.submitBy));
    const res = await submit(w.app, body);
    assert.equal(res.status, 200);
    assert.equal((await storedRun(w.p, run.runId)).firstReceivedAt, ms(run.submitBy));
  });

  it('expires a first receipt 1 ms after submitBy, whatever the client claims, and keeps it out of the ranking', async () => {
    const { w, run, body } = await runAt(closesAt - 10 * 60_000);
    w.p.clock.set(ms(run.submitBy) + 1);
    const claimedEarlier = JSON.stringify({ ...JSON.parse(body), submittedAt: run.finishAt });
    assert.equal((await submit(w.app, claimedEarlier)).body.code, 'INPUT_INVALID', 'a client time is not even accepted as input');
    const late = await submit(w.app, body);
    assert.deepEqual([late.status, late.body.code, late.body.retryable], [410, 'RUN_EXPIRED', false]);
    const stored = await storedRun(w.p, run.runId);
    assert.deepEqual([stored.state, stored.inputHash], ['EXPIRED', hashInputFrames(framesOf('banking'))]);
    assert.equal(await w.p.redis.get(Keys.active('t2_alice')), undefined, 'the slot is freed');
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
    // A retry gets the same answer.
    assert.equal((await submit(w.app, body)).body.code, 'RUN_EXPIRED');
  });
});

describe('a run started just before the daily close', () => {
  it('is verified in grace after midnight and ranked on its own old day', async () => {
    const { w, run, body } = await runAt(closesAt - 3_001);
    const tomorrow = await seedDay(w.p, TOMORROW);
    assert.equal(ms(run.startAt), closesAt - 1);
    assert.equal(ms(run.submitBy), closesAt + 74_999, 'the latest possible deadline is under 75 s after the close');
    w.p.clock.set(ms(run.submitBy));
    const res = await submit(w.app, body);
    assert.equal(res.status, 200);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), 9);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TOMORROW)), 0);
    const board = await call<LeaderboardResponse>(w.app, 'GET', '/api/leaderboard');
    assert.deepEqual([board.body.dayKey, board.body.competition, board.body.participants], [TODAY, 'GRACE', 1]);
    visit(w.p, tomorrow, 't2_alice');
    const todays = await call<LeaderboardResponse>(w.app, 'GET', '/api/leaderboard');
    assert.deepEqual([todays.body.dayKey, todays.body.participants], [TOMORROW, 0]);
  });

  it("never touches the new day's best or shortens a streak the new day extended", async () => {
    const { w, run, body } = await runAt(closesAt - 3_001);
    // The new day's records already exist when the old run lands.
    const newBest: BestRecord = {
      userId: 't2_alice',
      dayKey: TOMORROW,
      score: 2,
      runId: 'run77777777777777777777',
      acceptedAt: closesAt + 1,
      bestHaul: 2,
      bridgesBuilt: 0,
      excluded: false,
    };
    await w.p.redis.set(Keys.best(TOMORROW, 't2_alice'), JSON.stringify(newBest));
    const profile: ProfileRecord = {
      userId: 't2_alice',
      days: [TOMORROW],
      longestStreak: 1,
      preferences: { sound: false, reducedMotion: true },
      lastActiveAt: closesAt + 1,
    };
    await w.p.redis.set(Keys.profile('t2_alice'), JSON.stringify(profile));

    w.p.clock.set(ms(run.finishAt));
    assert.equal((await submit(w.app, body)).status, 200);
    assert.deepEqual(JSON.parse((await w.p.redis.get(Keys.best(TOMORROW, 't2_alice'))) ?? 'null'), newBest);
    const after = JSON.parse((await w.p.redis.get(Keys.profile('t2_alice'))) ?? 'null') as ProfileRecord;
    assert.deepEqual(after.days, [TODAY, TOMORROW]);
    assert.equal(after.longestStreak, 2);
    assert.deepEqual(after.preferences, profile.preferences, 'preferences are preserved');
  });
});

describe('after finalization', () => {
  it('rejects recovery of an interrupted verification once the verification deadline has passed', async () => {
    const { w, run, body } = await runAt(closesAt - 3_001);
    const stored = await storedRun(w.p, run.runId);
    const firstReceivedAt = ms(run.submitBy);
    await w.p.redis.set(
      Keys.run(run.runId),
      JSON.stringify({
        ...stored,
        state: 'VERIFYING',
        firstReceivedAt,
        inputHash: hashInputFrames(framesOf('banking')),
        leaseOwner: null,
        leaseExpiresAt: null,
      })
    );
    w.p.clock.set(firstReceivedAt + 30_000);
    assert.equal((await submit(w.app, body)).status, 200, 'recoverable through the inclusive deadline');

    const other = await runAt(closesAt - 3_001);
    const pending = await storedRun(other.w.p, other.run.runId);
    await other.w.p.redis.set(
      Keys.run(other.run.runId),
      JSON.stringify({ ...pending, state: 'VERIFYING', firstReceivedAt, inputHash: hashInputFrames(framesOf('banking')), leaseOwner: null, leaseExpiresAt: null })
    );
    other.w.p.clock.set(finalizesAt);
    const late = await submit(other.w.app, other.body);
    assert.deepEqual([late.status, late.body.code], [410, 'RUN_EXPIRED']);
    assert.equal(await other.w.p.redis.zCard(Keys.leaderboard(TODAY)), 0, 'final standings are unchanged');
    const board = await call<LeaderboardResponse>(other.w.app, 'GET', '/api/leaderboard');
    assert.equal(board.body.competition, 'FINAL');
  });

  it('keeps final standings and the ranking invariants after the day', async () => {
    const p = createTestPlatform(closesAt - 3_001);
    const app = createApp(p);
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    const run = await startRun(app);
    p.clock.set(ms(run.finishAt));
    await submit(app, submissionBody(run, framesOf('capacity')));
    p.clock.set(finalizesAt + 1);
    assert.ok((await checkRankingInvariants(p, TODAY)).ok);
    const board = await call<LeaderboardResponse>(app, 'GET', '/api/leaderboard');
    assert.deepEqual([board.body.competition, board.body.rows.map((r) => r.score)], ['FINAL', [12]]);
  });
});
