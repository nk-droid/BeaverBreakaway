import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app.ts';
import type { TestPlatform } from '../../src/server/platform/fakes.ts';
import { createModRoutes } from '../../src/server/routes/mod.ts';
import { DEFAULT_SCHEDULE } from '../../src/shared/challenges/batch.ts';
import type { ApiError, ModPrepareResponse, ModPublishResponse, ModStatus } from '../../src/shared/contracts/api.ts';
import { Keys, type AuditRecord } from '../../src/shared/contracts/storage.ts';
import { addDays } from '../../src/shared/contracts/time.ts';
import { MOD_ID, at, readContent, setup } from './ops-helpers.ts';
import { call } from './ranking-support.ts';

/** A date that is not in the bundled launch week, to show content is not tied to fixed dates. */
const TODAY = '2027-02-17';
const NOON = at(TODAY, 12);

const fresh = async (settings: Parameters<typeof setup>[2] = { publishingEnabled: false, launchDay: null }): Promise<{ p: TestPlatform; app: Hono }> => {
  const p = await setup(NOON, [], settings);
  p.as({ userId: MOD_ID });
  return { p, app: createApp(p) };
};

const prepare = (app: Hono, body: unknown = {}) => call<ModPrepareResponse & ApiError>(app, 'POST', '/api/mod/challenges/prepare', body);

const audits = async (p: TestPlatform): Promise<AuditRecord[]> => {
  const ids = await p.redis.zRange(Keys.auditIndex(), 0, -1);
  return (await p.redis.mGet(ids.map(({ member }) => Keys.audit(member)))).map((raw) => JSON.parse(raw ?? '{}') as AuditRecord);
};

describe('A70 prepare from templates (C6)', () => {
  it('materializes the next seven days for any date, validates them and approves nothing', async () => {
    const { p, app } = await fresh();
    const reply = await prepare(app);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.startDay, TODAY);
    assert.equal(reply.body.anchorDay, TODAY);
    assert.equal(reply.body.launchDay, null);
    assert.deepEqual(reply.body.results.map((r) => r.status), Array(7).fill('imported'));
    assert.deepEqual(reply.body.results.map((r) => r.state), Array(7).fill('VALIDATED'));
    assert.deepEqual(reply.body.results.map((r) => r.templateId), DEFAULT_SCHEDULE.slice(0, 7));
    assert.deepEqual(reply.body.results.map((r) => r.dailyNumber), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(reply.body.results.map((r) => r.dayKey), Array.from({ length: 7 }, (_, i) => addDays(TODAY, i)));
    for (const result of reply.body.results) {
      const stored = await readContent(p, result.contentHash ?? '');
      assert.equal(stored?.state, 'VALIDATED');
      assert.equal(stored?.manifest.dayKey, result.dayKey);
      assert.equal(stored?.report?.ok, true);
    }
    assert.deepEqual(await p.redis.hGetAll(Keys.queue()), {});
    assert.equal(await p.redis.zCard(Keys.contentIndex()), 7);
    const actions = (await audits(p)).map((a) => a.action);
    assert.equal(actions.filter((a) => a === 'content.import').length, 7);
    assert.equal(actions.at(-1), 'content.prepare');
  });

  it('is idempotent per hash', async () => {
    const { p, app } = await fresh();
    const first = await prepare(app);
    const second = await prepare(app);
    assert.deepEqual(second.body.results.map((r) => r.status), Array(7).fill('existing'));
    assert.deepEqual(second.body.results.map((r) => r.contentHash), first.body.results.map((r) => r.contentHash));
    assert.equal(await p.redis.zCard(Keys.contentIndex()), 7);
  });

  it('numbers and rotates from the launch day, so a later batch gives the same day the same hash', async () => {
    const launch = addDays(TODAY, -2);
    const { app } = await fresh({ publishingEnabled: false, launchDay: launch });
    const reply = await prepare(app, { days: 3 });
    assert.equal(reply.body.anchorDay, launch);
    assert.deepEqual(reply.body.results.map((r) => r.dailyNumber), [3, 4, 5]);
    assert.deepEqual(reply.body.results.map((r) => r.templateId), DEFAULT_SCHEDULE.slice(2, 5));
    const later = await prepare(app, { startDay: addDays(TODAY, 1), days: 2 });
    assert.deepEqual(later.body.results.map((r) => r.status), ['existing', 'existing']);
    assert.equal(later.body.results[0]?.contentHash, reply.body.results[1]?.contentHash);
  });

  it('skips frozen and pre-launch days and never touches an approved entry', async () => {
    const { p, app } = await fresh({ publishingEnabled: false, launchDay: addDays(TODAY, 1) });
    const reply = await prepare(app, { days: 2 });
    assert.equal(reply.body.results[0]?.status, 'skipped');
    assert.match(reply.body.results[0]?.detail ?? '', /before the launch day/);
    assert.equal(reply.body.results[1]?.status, 'imported');

    await p.redis.hSet(Keys.dayChallenge(), { [addDays(TODAY, 1)]: 'bb-frozen-elsewhere' });
    const again = await prepare(app, { startDay: addDays(TODAY, 1), days: 1 });
    assert.equal(again.body.results[0]?.status, 'skipped');
    assert.match(again.body.results[0]?.detail ?? '', /frozen/);
  });

  it('validates its input and is moderators only', async () => {
    const { p, app } = await fresh();
    for (const body of [{ days: 0 }, { days: 15 }, { days: '7' }, { startDay: addDays(TODAY, -1) }, { startDay: 'tomorrow' }, { extra: 1 }]) {
      assert.equal((await prepare(app, body)).body.code, 'INPUT_INVALID', JSON.stringify(body));
    }
    const late = await prepare(app, { startDay: addDays(TODAY, 59), days: 3 });
    assert.deepEqual(late.body.results.map((r) => r.status), ['imported', 'imported', 'failed']);
    assert.match(late.body.results[2]?.detail ?? '', /60 days ahead/);
    p.as({ userId: 't2_player' });
    assert.equal((await prepare(app)).body.code, 'MOD_REQUIRED');
  });

  it('reports a template that is not bundled as failed', async () => {
    const { p } = await fresh();
    const app = createModRoutes(p, { bundledTemplates: async () => [] });
    const reply = await prepare(app, { days: 1 });
    assert.equal(reply.body.results[0]?.status, 'failed');
    assert.match(reply.body.results[0]?.detail ?? '', /not bundled/);
  });
});

describe('A70 operator flow on a fresh install', () => {
  it('prepare, approve today, create the post, then enable automatic posting', async () => {
    const { p, app } = await fresh();
    let status = (await call<ModStatus>(app, 'GET', '/api/mod/status')).body;
    assert.equal(status.week[0]?.entry, null);
    assert.equal(status.settings.launchDay, null);

    // Set the launch day to today, as the guide offers.
    assert.equal((await call<{ status: string }>(app, 'POST', '/api/mod/settings', { launchDay: TODAY })).body.status, 'updated');
    const prepared = await prepare(app);
    status = (await call<ModStatus>(app, 'GET', '/api/mod/status')).body;
    const todayDraft = status.week[0]?.candidates[0];
    assert.equal(todayDraft?.contentHash, prepared.body.results[0]?.contentHash);
    assert.equal(todayDraft?.state, 'VALIDATED');

    const approved = await call<{ status: string }>(app, 'POST', '/api/mod/challenges/approve', { dayKey: TODAY, contentHash: todayDraft?.contentHash });
    assert.equal(approved.body.status, 'approved');
    const created = await call<ModPublishResponse>(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY });
    assert.equal(created.body.result.status, 'published');
    assert.equal(p.reddit.posts[0]?.title, 'Beaver Breakaway — Daily #001: Mill Creek');
    assert.equal(p.reddit.posts[0]?.postData?.dayKey, TODAY);

    // Automatic posting needs an approved upcoming day: approve tomorrow, then enable.
    const tomorrow = prepared.body.results[1];
    assert.match((await call<ApiError>(app, 'POST', '/api/mod/settings', { publishingEnabled: true })).body.message, /Approve at least one/);
    await call(app, 'POST', '/api/mod/challenges/approve', { dayKey: tomorrow?.dayKey, contentHash: tomorrow?.contentHash });
    assert.equal((await call<{ status: string }>(app, 'POST', '/api/mod/settings', { publishingEnabled: true })).body.status, 'updated');
  });
});
