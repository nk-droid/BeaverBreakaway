import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiError, BootstrapResponse, ProfileDeleteResponse } from '../../src/shared/contracts/api.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { dayWindow } from '../../src/shared/contracts/time.ts';
import { deletePlayerData } from '../../src/server/services/profile.ts';
import { checkRankingInvariants, excludePlayer } from '../../src/server/services/ranking.ts';
import {
  NOON,
  TODAY,
  YESTERDAY,
  call,
  framesOf,
  playRun,
  seedDay,
  startRun,
  submissionBody,
  submit,
  visit,
  world,
  type Seeded,
  type TranscriptName,
  type World,
} from './ranking-support.ts';

const remove = (w: World, body: unknown = { confirm: 'DELETE' }) =>
  call<ProfileDeleteResponse & ApiError>(w.app, 'POST', '/api/profile/delete', body);

/** Alice and Bob each play yesterday and today; Alice then has a run in progress. */
const history = async (): Promise<{ w: World; yesterday: Seeded; today: Seeded; activeRunId: string }> => {
  const w = await world(dayWindow(YESTERDAY).opensAt + 12 * 3_600_000);
  const yesterday = w.today;
  const plays = async (post: Seeded, entries: [string, TranscriptName][]): Promise<void> => {
    for (const [userId, name] of entries) {
      visit(w.p, post, userId);
      assert.equal((await playRun({ ...w, today: post }, name)).reply.status, 200);
    }
  };
  await plays(yesterday, [
    ['t2_alice', 'capacity'],
    ['t2_bob', 'bridge'],
  ]);
  w.p.clock.set(NOON);
  const today = await seedDay(w.p, TODAY);
  await plays(today, [
    ['t2_alice', 'banking'],
    ['t2_bob', 'banking'],
  ]);
  visit(w.p, today, 't2_alice');
  const active = await startRun(w.app);
  return { w: { ...w, today }, yesterday, today, activeRunId: active.runId };
};

const aliceKeys = (activeRunId: string): string[] => [
  Keys.profile('t2_alice'),
  Keys.userDays('t2_alice'),
  Keys.active('t2_alice'),
  Keys.run(activeRunId),
  ...[YESTERDAY, TODAY].flatMap((day) => [Keys.best(day, 't2_alice'), Keys.replay(day, 't2_alice')]),
];

const expectConsistent = async (w: World): Promise<void> => {
  for (const day of [YESTERDAY, TODAY]) assert.deepEqual((await checkRankingInvariants(w.p, day)).problems, [], day);
};

describe('POST /api/profile/delete', () => {
  it("removes the caller's profile, bests, ranking entries, replays, active run and index, keeping rankings consistent", async () => {
    const { w, activeRunId } = await history();
    for (const key of aliceKeys(activeRunId)) assert.notEqual(await w.p.redis.get(key).catch(() => 'non-string'), undefined, key);
    const bobBefore = await Promise.all([YESTERDAY, TODAY].map((day) => w.p.redis.get(Keys.best(day, 't2_bob'))));

    const res = await remove(w);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { deleted: true, pendingCleanup: false });

    assert.deepEqual(w.p.redis.controls.keys().filter((key) => key.includes('t2_alice') && !key.includes(':rate:')), []);
    const index = (await w.p.redis.zRange(Keys.expiryIndex(), 0, -1)).map((row) => row.member);
    assert.ok(!index.some((key) => key.includes('t2_alice') && !key.includes(':rate:')), 'no cleanup-index entry names the player');
    for (const day of [YESTERDAY, TODAY]) assert.equal(await w.p.redis.zScore(Keys.leaderboard(day), 't2_alice'), undefined);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(YESTERDAY)), { '12': '0', '15': '1' });
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '9': '1' });
    assert.deepEqual(await Promise.all([YESTERDAY, TODAY].map((day) => w.p.redis.get(Keys.best(day, 't2_bob')))), bobBefore);
    await expectConsistent(w);

    const boot = await call<BootstrapResponse>(w.app, 'GET', '/api/bootstrap');
    assert.deepEqual(
      [boot.body.player.best, boot.body.player.rank, boot.body.player.streak, boot.body.player.activeRun],
      [null, null, { current: 0, longest: 0 }, null]
    );
    assert.equal(boot.body.challenge?.competition.participants, 1);
  });

  it('is idempotent: a repeat answers the same and changes nothing', async () => {
    const { w } = await history();
    assert.equal((await remove(w)).status, 200);
    const keys = w.p.redis.controls.keys();
    const again = await remove(w);
    assert.deepEqual([again.status, again.body], [200, { deleted: true, pendingCleanup: false }]);
    assert.deepEqual(w.p.redis.controls.keys(), keys);
    await expectConsistent(w);
  });

  it('refuses a logged-out caller and any body other than the exact confirmation', async () => {
    const { w, activeRunId } = await history();
    visit(w.p, w.today);
    assert.deepEqual([(await remove(w)).status, (await remove(w)).body.code], [401, 'AUTH_REQUIRED']);
    visit(w.p, w.today, 't2_alice');
    for (const body of [{}, { confirm: 'delete' }, { confirm: 'DELETE', userId: 't2_bob' }, [], 'nope', '{"confirm":']) {
      const res = await remove(w, body);
      assert.deepEqual([res.status, res.body.code], [400, 'INPUT_INVALID'], JSON.stringify(body));
    }
    assert.ok(await w.p.redis.get(Keys.profile('t2_alice')));
    assert.ok(await w.p.redis.get(Keys.run(activeRunId)));
  });

  it('resumes cleanly after an interruption mid-batch', async () => {
    const { w } = await history();
    const watch = w.p.redis.watch;
    let watches = 0;
    w.p.redis.watch = async (...keys) => {
      watches += 1;
      // 1: active run, 2: first day, 3: second day fails before applying.
      if (watches === 3) w.p.redis.controls.failNextExec('before-apply');
      return watch(...keys);
    };
    const interrupted = await remove(w);
    assert.deepEqual([interrupted.status, interrupted.body.code, interrupted.body.retryable], [503, 'STORAGE_UNAVAILABLE', true]);
    w.p.redis.watch = watch;
    // Partial but consistent: the first day is gone, the second and the profile remain.
    assert.equal(await w.p.redis.get(Keys.best(YESTERDAY, 't2_alice')), undefined);
    assert.ok(await w.p.redis.get(Keys.best(TODAY, 't2_alice')));
    assert.ok(await w.p.redis.get(Keys.profile('t2_alice')));
    await expectConsistent(w);

    const resumed = await remove(w);
    assert.deepEqual(resumed.body, { deleted: true, pendingCleanup: false });
    assert.deepEqual(w.p.redis.controls.keys().filter((key) => key.includes('t2_alice') && !key.includes(':rate:')), []);
    await expectConsistent(w);
  });

  it('reports pending cleanup when a request stops at its batch bound, and a repeat finishes', async () => {
    const { w } = await history();
    assert.deepEqual(await deletePlayerData(w.p, 't2_alice', 1), { daysRemoved: 1, daysRemaining: 1, complete: false });
    assert.ok(await w.p.redis.get(Keys.profile('t2_alice')), 'the profile goes last');
    await expectConsistent(w);
    assert.deepEqual(await deletePlayerData(w.p, 't2_alice', 0), { daysRemoved: 0, daysRemaining: 1, complete: false });
    assert.deepEqual((await remove(w)).body, { deleted: true, pendingCleanup: false });
    await expectConsistent(w);
  });

  it('sweeps a best record the profile lists but the index lost, keeping the ranking consistent', async () => {
    const { w } = await history();
    await w.p.redis.zRem(Keys.userDays('t2_alice'), [YESTERDAY]);
    assert.deepEqual((await remove(w)).body, { deleted: true, pendingCleanup: false });
    assert.equal(await w.p.redis.get(Keys.best(YESTERDAY, 't2_alice')), undefined);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(YESTERDAY), 't2_alice'), undefined);
    await expectConsistent(w);
  });

  it('keeps the exclusion record so a returning player cannot dodge it', async () => {
    const { w } = await history();
    await excludePlayer(w.p, TODAY, 't2_alice', 'review', 't2_mod');
    assert.equal((await remove(w)).status, 200);
    assert.equal(await w.p.redis.get(Keys.best(TODAY, 't2_alice')), undefined, 'the retained excluded best is removed too');
    assert.ok(await w.p.redis.hGet(Keys.exclusions(TODAY), 't2_alice'), 'the minimal abuse record stays');
    await expectConsistent(w);
    const back = await playRun(w, 'bridge');
    assert.equal(back.reply.body.code, 'CONFLICT');
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), undefined);
  });

  it('stops the run in progress so it cannot recreate data after deletion', async () => {
    const { w, activeRunId } = await history();
    assert.equal((await remove(w)).status, 200);
    w.p.clock.set(NOON + 10 * 60_000);
    const run = { runId: activeRunId, contentHash: w.today.manifest.contentHash, rulesVersion: w.today.manifest.rulesVersion } as never;
    const late = await submit(w.app, submissionBody(run, framesOf('bridge')));
    assert.deepEqual([late.status, late.body.code], [404, 'RUN_NOT_FOUND']);
    assert.equal(await w.p.redis.get(Keys.profile('t2_alice')), undefined);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_alice'), undefined);
  });
});
