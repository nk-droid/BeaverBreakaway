import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app.ts';
import type { TestPlatform } from '../../src/server/platform/fakes.ts';
import type { ModRankingsResponse, ModStatus } from '../../src/server/services/moderation.ts';
import type { PublishResult } from '../../src/server/services/publication.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import type {
  ApiError,
  BootstrapResponse,
  LeaderboardResponse,
  PublicationView,
  RunStatusResponse,
} from '../../src/shared/contracts/api.ts';
import { withContentHash } from '../../src/shared/contracts/manifest.ts';
import { Keys, type AuditRecord, type Settings } from '../../src/shared/contracts/storage.ts';
import { addDays } from '../../src/shared/contracts/time.ts';
import { LAUNCH, MOD_ID, at, manifestFor, readPublication, setup } from './ops-helpers.ts';
import { call, framesOf, playRun, startRun, submissionBody, submit, visit, world, type World } from './ranking-support.ts';

const MOD = 't2_mod';

const asMod = (p: TestPlatform): void => p.as({ userId: MOD, username: 'mod' });

const audits = async (p: TestPlatform): Promise<AuditRecord[]> => {
  const ids = await p.redis.zRange(Keys.auditIndex(), 0, -1);
  return (await p.redis.mGet(ids.map(({ member }) => Keys.audit(member)))).map((raw) => JSON.parse(raw ?? '{}') as AuditRecord);
};

const modWorld = async (): Promise<World> => {
  const w = await world();
  w.p.reddit.moderators.add(MOD);
  return w;
};

describe('A70 void (D09)', () => {
  it('stops ranked starts and submissions, keeps receipts and is explained in bootstrap', async () => {
    const w = await modWorld();
    const { p, app, today } = w;
    const day = today.manifest.dayKey;

    visit(p, today, 't2_ann');
    const accepted = await playRun(w, 'banking');
    assert.equal(accepted.reply.status, 200);
    visit(p, today, 't2_bob');
    const inFlight = await startRun(app);

    asMod(p);
    const voided = await call<{ status: string; voidReason: string } & ApiError>(app, 'POST', '/api/mod/daily/void', {
      dayKey: day,
      reason: 'A bridge anchor sat inside the lodge',
    });
    assert.equal(voided.status, 200);
    assert.equal(voided.body.status, 'voided');
    const again = await call<{ status: string }>(app, 'POST', '/api/mod/daily/void', { dayKey: day, reason: 'twice' });
    assert.equal(again.body.status, 'already-voided');

    visit(p, today, 't2_cat');
    const start = await call<ApiError>(app, 'POST', '/api/runs/start', {});
    assert.equal(start.body.code, 'DAILY_CLOSED');

    visit(p, today, 't2_bob');
    p.clock.set(Date.parse(inFlight.finishAt));
    const late = await submit(app, submissionBody(inFlight, framesOf('capacity')));
    assert.equal(late.body.code, 'DAILY_CLOSED');

    visit(p, today, 't2_ann');
    const kept = await call<RunStatusResponse>(app, 'GET', `/api/runs/${accepted.run.runId}`);
    assert.equal(kept.body.state, 'ACCEPTED');
    assert.equal(kept.body.receipt?.score, accepted.reply.body.score);

    const boot = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
    assert.equal(boot.body.challenge?.competition.state, 'VOID');
    assert.equal(boot.body.challenge?.competition.voidReason, 'A bridge anchor sat inside the lodge');

    const [audit] = (await audits(p)).filter((a) => a.action === 'daily.void');
    assert.equal(audit?.actor, MOD);
    assert.equal(audit?.reason, 'A bridge anchor sat inside the lodge');
  });

  it('needs a reason and a frozen day within bounds', async () => {
    const w = await modWorld();
    asMod(w.p);
    const day = w.today.manifest.dayKey;
    assert.match((await call<ApiError>(w.app, 'POST', '/api/mod/daily/void', { dayKey: day, reason: ' ' })).body.message, /reason/);
    assert.equal((await call<ApiError>(w.app, 'POST', '/api/mod/daily/void', { dayKey: day })).body.code, 'INPUT_INVALID');
    assert.equal((await call<ApiError>(w.app, 'POST', '/api/mod/daily/void', { dayKey: addDays(day, -1), reason: 'none here' })).body.code, 'NOT_FOUND');
    assert.equal((await call<ApiError>(w.app, 'POST', '/api/mod/daily/void', { dayKey: addDays(day, 1), reason: 'future' })).body.code, 'INPUT_INVALID');
  });
});

describe('A70 exclude and restore (L06)', () => {
  it('keeps best records, ranking and buckets consistent and never shows the reason to players', async () => {
    const w = await modWorld();
    const { p, app, today } = w;
    const day = today.manifest.dayKey;
    for (const [user, run] of [['t2_ann', 'bridge'], ['t2_bob', 'capacity'], ['t2_cat', 'banking']] as const) {
      visit(p, today, user);
      assert.equal((await playRun(w, run)).reply.status, 200);
    }
    asMod(p);
    const before = await call<ModRankingsResponse>(app, 'GET', `/api/mod/leaderboard?day=${day}`);
    assert.deepEqual(before.body.rows.map((r) => [r.userId, r.score, r.rank]), [['t2_ann', 15, 1], ['t2_bob', 12, 2], ['t2_cat', 9, 3]]);

    assert.match(
      (await call<ApiError>(app, 'POST', '/api/mod/leaderboard/exclude', { dayKey: day, userId: 't2_bob', restore: false })).body.message,
      /reason/
    );
    const excluded = await call<{ status: string; score: number; playerRef: string }>(app, 'POST', '/api/mod/leaderboard/exclude', {
      dayKey: day,
      userId: 't2_bob',
      reason: 'Shared an automated input script',
      restore: false,
    });
    assert.equal(excluded.body.status, 'excluded');
    assert.equal(excluded.body.score, 12);
    assert.deepEqual(await checkRankingInvariants(p, day), { ok: true, problems: [], participants: 2, histogramTotal: 2 });

    const during = await call<ModRankingsResponse>(app, 'GET', `/api/mod/leaderboard?day=${day}`);
    assert.deepEqual(during.body.rows.map((r) => [r.userId, r.rank]), [['t2_ann', 1], ['t2_cat', 2]]);
    assert.equal(during.body.excluded[0]?.userId, 't2_bob');
    assert.equal(during.body.excluded[0]?.reason, 'Shared an automated input script');

    visit(p, today, 't2_ann');
    const board = await call<LeaderboardResponse>(app, 'GET', '/api/leaderboard');
    assert.equal(board.body.participants, 2);
    assert.equal(JSON.stringify(board.body).includes('automated'), false);
    visit(p, today, 't2_bob');
    assert.equal((await playRun(w, 'bridge')).reply.body.code, 'CONFLICT');

    asMod(p);
    const restored = await call<{ status: string; score: number }>(app, 'POST', '/api/mod/leaderboard/exclude', {
      dayKey: day,
      userId: 't2_bob',
      reason: 'Appeal accepted after review',
      restore: true,
    });
    assert.equal(restored.body.status, 'restored');
    assert.equal(restored.body.score, 12);
    assert.deepEqual(await checkRankingInvariants(p, day), { ok: true, problems: [], participants: 3, histogramTotal: 3 });

    const trail = (await audits(p)).filter((a) => a.action.startsWith('ranking.'));
    assert.deepEqual(trail.map((a) => [a.action, a.reason]), [
      ['ranking.exclude', 'Shared an automated input script'],
      ['ranking.restore', 'Appeal accepted after review'],
    ]);
    for (const audit of trail) {
      assert.equal(audit.actor, MOD);
      assert.equal(audit.detail.includes('t2_bob'), false);
      assert.match(audit.detail, new RegExp(`player=${excluded.body.playerRef}`));
    }
  });

  it('validates the player ID and the day bounds', async () => {
    const w = await modWorld();
    asMod(w.p);
    const day = w.today.manifest.dayKey;
    const bad = (body: unknown): Promise<string> =>
      call<ApiError>(w.app, 'POST', '/api/mod/leaderboard/exclude', body).then((r) => r.body.code);
    assert.equal(await bad({ dayKey: day, userId: 'bob', reason: 'reason here', restore: false }), 'INPUT_INVALID');
    assert.equal(await bad({ dayKey: addDays(day, 1), userId: 't2_bob', reason: 'reason here' }), 'INPUT_INVALID');
    assert.equal(await bad({ dayKey: day, userId: 't2_bob', reason: 'reason here', restore: 'yes' }), 'INPUT_INVALID');
    assert.equal((await call<ApiError>(w.app, 'GET', '/api/mod/leaderboard?day=2020-01-01')).body.code, 'INPUT_INVALID');
  });
});

describe('A70 settings', () => {
  const settingsOf = async (p: TestPlatform): Promise<Settings> => JSON.parse((await p.redis.get(Keys.settings())) ?? '{}') as Settings;
  const post = (app: Hono, body: unknown) => call<{ status: string; settings: { publishingEnabled: boolean } } & ApiError>(app, 'POST', '/api/mod/settings', body);
  const TODAY = LAUNCH;

  it('enabling needs a launch day and an approved upcoming day; pausing always works', async () => {
    const p = await setup(at(TODAY, 9), [], { publishingEnabled: false, launchDay: null });
    asMod(p);
    const app = createApp(p);
    assert.match((await post(app, { publishingEnabled: true })).body.message, /launch day/);
    assert.match((await post(app, { publishingEnabled: true, launchDay: TODAY })).body.message, /Approve at least one/);
    assert.equal((await settingsOf(p)).launchDay, null);

    assert.equal((await post(app, { launchDay: TODAY })).body.status, 'updated');
    const tomorrow = manifestFor(addDays(TODAY, 1));
    await call(app, 'POST', '/api/mod/challenges/import', { manifest: tomorrow });
    await call(app, 'POST', '/api/mod/challenges/approve', { dayKey: tomorrow.dayKey, contentHash: tomorrow.contentHash });
    const enabled = await post(app, { publishingEnabled: true });
    assert.equal(enabled.body.status, 'updated');
    assert.equal((await settingsOf(p)).publishingEnabled, true);
    assert.equal((await settingsOf(p)).initializedAt, 1);
    assert.equal((await post(app, { publishingEnabled: true })).body.status, 'unchanged');
    assert.equal((await post(app, { publishingEnabled: false })).body.status, 'updated');

    const trail = (await audits(p)).filter((a) => a.action === 'settings.update').map((a) => a.reason);
    assert.deepEqual(trail, ['launch day unset -> 2026-12-04', 'posting enabled', 'posting paused']);
  });

  it('never rewrites frozen days: the launch day is fixed once a daily is published and must keep approved numbers', async () => {
    const p = await setup(at(TODAY, 9), [TODAY], { publishingEnabled: false, launchDay: TODAY });
    asMod(p);
    const app = createApp(p);
    assert.match((await post(app, { launchDay: addDays(TODAY, -2) })).body.message, /past/);
    const tomorrow = manifestFor(addDays(TODAY, 1));
    await call(app, 'POST', '/api/mod/challenges/import', { manifest: tomorrow });
    await call(app, 'POST', '/api/mod/challenges/approve', { dayKey: tomorrow.dayKey, contentHash: tomorrow.contentHash });
    assert.match((await post(app, { launchDay: addDays(TODAY, 1) })).body.message, /would not match/);

    await call(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    assert.equal(await p.redis.hGet(Keys.dayChallenge(), TODAY), `bb-${TODAY}`);
    assert.match((await post(app, { launchDay: addDays(TODAY, 3) })).body.message, /fixed/);
    assert.equal((await settingsOf(p)).launchDay, TODAY);
  });

  it('rejects malformed settings requests', async () => {
    const p = await setup(at(TODAY, 9), []);
    asMod(p);
    const app = createApp(p);
    assert.equal((await post(app, {})).body.message, 'Nothing to change');
    assert.equal((await post(app, { publishingEnabled: 'yes' })).body.code, 'INPUT_INVALID');
    assert.equal((await post(app, { launchDay: '12/05/2026' })).body.code, 'INPUT_INVALID');
    assert.equal((await post(app, { publishingEnabled: true, isModerator: true })).body.message, 'Unknown field: isModerator');
  });
});

describe('A70 publishing actions', () => {
  const TODAY = LAUNCH;
  type Outcome = { result: PublishResult; publication: PublicationView | null } & ApiError;

  it("an exhausted queue shows the warning and creating today's post invents nothing (D07)", async () => {
    const p = await setup(at(TODAY, 9), []);
    asMod(p);
    const app = createApp(p);
    const status = await call<ModStatus>(app, 'GET', '/api/mod/status');
    assert.equal(status.body.queueWarning, true);
    assert.deepEqual(status.body.week.map((d) => d.entry), Array(7).fill(null));
    const ensure = await call<Outcome>(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    assert.equal(ensure.status, 200);
    assert.equal(ensure.body.result.status, 'no-content');
    assert.equal(ensure.body.publication, null);
    assert.equal(p.reddit.createCalls, 0);
    assert.deepEqual(await p.redis.hGetAll(Keys.dayChallenge()), {});
    assert.equal((await audits(p)).at(-1)?.action, 'daily.ensure');
  });

  it("creates today's missing post even while automatic posting is paused, and only for today", async () => {
    const p = await setup(at(TODAY, 9), [TODAY], { publishingEnabled: false });
    asMod(p);
    const app = createApp(p);
    assert.match((await call<ApiError>(app, 'POST', '/api/mod/daily/ensure', { dayKey: addDays(TODAY, 1) })).body.message, /Only today/);
    const ensure = await call<Outcome>(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    assert.equal(ensure.body.result.status, 'published');
    assert.equal(ensure.body.publication?.state, 'PUBLISHED');
    assert.equal((await call<Outcome>(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY })).body.result.status, 'existing');
    assert.equal(p.reddit.createCalls, 1);
  });

  it('reconciles, adopts and retries an uncertain day with each action audited', async () => {
    const p = await setup(at(TODAY, 9), [TODAY]);
    asMod(p);
    const app = createApp(p);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await call(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    assert.equal((await readPublication(p, TODAY))?.state, 'RECONCILE_REQUIRED');

    const scan = await call<Outcome>(app, 'POST', '/api/mod/daily/reconcile', { dayKey: TODAY, action: 'reconcile' });
    assert.equal(scan.body.result.status, 'reconcile-required');
    const bad = (body: unknown): Promise<string> => call<ApiError>(app, 'POST', '/api/mod/daily/reconcile', body).then((r) => r.body.message);
    assert.match(await bad({ dayKey: TODAY, action: 'delete' }), /action must be/);
    assert.match(await bad({ dayKey: TODAY, action: 'adopt' }), /postId/);
    assert.match(await bad({ dayKey: TODAY, action: 'reconcile', postId: 't3_x' }), /only used with adopt/);
    assert.match(await bad({ dayKey: addDays(TODAY, 1), action: 'reconcile' }), /between/);

    const adopted = await call<Outcome>(app, 'POST', '/api/mod/daily/reconcile', { dayKey: TODAY, action: 'adopt', postId: 'fake1' });
    assert.equal(adopted.body.result.status, 'adopted');
    assert.equal(adopted.body.publication?.postId, 't3_fake1');
    assert.equal(p.reddit.createCalls, 1);
    const actions = (await audits(p)).map((a) => a.action);
    assert.deepEqual(actions, ['daily.ensure', 'daily.reconcile', 'publication.adopt']);
  });

  it('retry-create is explicit and records its possible-duplicate consequence', async () => {
    const p = await setup(at(TODAY, 9), [TODAY]);
    asMod(p);
    const app = createApp(p);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await call(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    const retried = await call<Outcome>(app, 'POST', '/api/mod/daily/reconcile', { dayKey: TODAY, action: 'retry-create' });
    assert.equal(retried.body.result.status, 'published');
    assert.match(retried.body.result.detail ?? '', /^POSSIBLE_DUPLICATE/);
    const retry = (await audits(p)).find((a) => a.action === 'publication.retry-create');
    assert.match(retry?.reason ?? '', /POSSIBLE_DUPLICATE/);
    assert.equal(retry?.actor, MOD_ID);
  });
});

describe('A70 status', () => {
  it('reports both days, the seven-day queue, imports, health, storage failures, cleanup backlog and audit', async () => {
    const TODAY = LAUNCH;
    const p = await setup(at(TODAY, 9), [TODAY]);
    asMod(p);
    p.reddit.names.set(MOD, 'river_mod');
    const app = createApp(p);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await call(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    const next = manifestFor(addDays(TODAY, 2));
    await call(app, 'POST', '/api/mod/challenges/import', { manifest: next });
    const { contentHash: _h, ...body } = next;
    const alternative = withContentHash({ ...body, title: 'Alternative' });
    await call(app, 'POST', '/api/mod/challenges/import', { manifest: alternative });
    await call(app, 'POST', '/api/mod/challenges/approve', { dayKey: next.dayKey, contentHash: next.contentHash });
    await p.redis.hSet(Keys.health(), { cleanup: JSON.stringify({ at: 5, ok: false, detail: 'ERROR redis' }) });
    await p.redis.zAdd(Keys.expiryIndex(), { member: Keys.run('old1'), score: 1 }, { member: Keys.run('old2'), score: 2 });

    const { body: status } = await call<ModStatus>(app, 'GET', '/api/mod/status');
    assert.equal(status.today, TODAY);
    assert.deepEqual(status.days.map((d) => d.dayKey), [addDays(TODAY, -1), TODAY]);
    const today = status.days[1];
    assert.equal(today?.uncertain, true);
    assert.equal(today?.publication?.state, 'RECONCILE_REQUIRED');
    assert.equal(status.publication?.state, 'RECONCILE_REQUIRED');
    assert.equal(today?.competition.state, 'OPEN');
    assert.equal(today?.competition.title, 'The Shortcut');

    assert.equal(status.week.length, 7);
    assert.equal(status.week[0]?.entry?.state, 'FROZEN');
    assert.equal(status.week[0]?.frozenChallengeId, `bb-${TODAY}`);
    assert.equal(status.week[2]?.entry?.contentHash, next.contentHash);
    assert.equal(status.week[2]?.entry?.state, 'APPROVED');
    assert.equal(status.week[2]?.entry?.approvedBy, 'river_mod');
    assert.deepEqual(status.week[2]?.candidates.map((c) => c.contentHash), [alternative.contentHash]);
    assert.equal(status.week[2]?.dailyNumber, 3);
    assert.equal(status.queue.length, 2);
    assert.equal(status.queueWarning, true);
    assert.deepEqual(status.imports.map((i) => i.title).sort(), ['Alternative', 'The Shortcut']);

    assert.deepEqual(status.storage, { ok: false, failing: ['cleanup'] });
    assert.equal(status.cleanup.backlog, 2);
    assert.equal(status.audit[0]?.action, 'content.approve');
    assert.equal(status.audit[0]?.actor, 'river_mod');
    assert.equal(status.recentAudit[0]?.actor, 'river_mod');
    assert.equal(JSON.stringify(status).includes('"owner"'), false);
  });
});
