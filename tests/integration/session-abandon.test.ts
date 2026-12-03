import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { AbandonResponse, ApiError, RunStartResponse } from '../../src/shared/contracts/api.ts';
import { postDataFor, withContentHash, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { Keys, type ChallengeRecord, type PostRecord, type RunRecord } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, dayWindow, isoOf, type DayKey } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';

// ------------------------------------------------------------ fixtures

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;
const TODAY: DayKey = '2026-12-10';
const NOON = dayWindow(TODAY).opensAt + 12 * 3_600_000;

/** Seeds today's frozen challenge (the m0 fixture re-dated) and its canonical post. */
const seedToday = async (p: TestPlatform) => {
  const { contentHash: _old, ...body } = FIXTURE;
  const win = dayWindow(TODAY);
  const manifest = withContentHash({
    ...body,
    challengeId: `bb-${TODAY}`,
    dayKey: TODAY,
    opensAt: isoOf(win.opensAt),
    closesAt: isoOf(win.closesAt),
  });
  const record: ChallengeRecord = { manifest, frozenAt: win.opensAt + 2_000, voided: null };
  await p.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify(record));
  await p.redis.hSet(Keys.dayChallenge(), { [TODAY]: manifest.challengeId });
  const postId = 't3_today';
  const post: PostRecord = {
    postId,
    dayKey: TODAY,
    challengeId: manifest.challengeId,
    contentHash: manifest.contentHash,
    rulesVersion: manifest.rulesVersion,
    canonical: true,
    removedAt: null,
  };
  await p.redis.set(Keys.post(postId), JSON.stringify(post));
  return { manifest, postId, postData: postDataFor(manifest) };
};

const call = async <T>(app: Hono, method: 'GET' | 'POST', path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, body: (await res.json()) as T };
};

const abandon = (app: Hono, body: unknown) => call<AbandonResponse & ApiError>(app, 'POST', '/api/runs/abandon', body);

const storedRun = async (p: TestPlatform, runId: string): Promise<RunRecord> =>
  JSON.parse((await p.redis.get(Keys.run(runId))) ?? 'null') as RunRecord;

/** A platform with today's post open as `t2_alice`, who has just started a run. */
const withRun = async () => {
  const p = createTestPlatform(NOON);
  const app = createApp(p);
  const today = await seedToday(p);
  const as = (userId: string | undefined): void =>
    p.as({ postId: today.postId, postData: today.postData, userId, username: userId ? `name_${userId}` : undefined });
  as('t2_alice');
  const started = await call<RunStartResponse>(app, 'POST', '/api/runs/start');
  assert.equal(started.status, 200);
  return { p, app, as, runId: started.body.runId };
};

// ------------------------------------------------------------ tests

describe('POST /api/runs/abandon', () => {
  it("abandons the caller's own ISSUED run and clears the pointer, keeping the original expiry", async () => {
    const { p, app, runId } = await withRun();
    const before = await storedRun(p, runId);
    p.clock.set(NOON + 20_000);
    const res = await abandon(app, { runId });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { runId, state: 'ABANDONED' });
    assert.deepEqual(await storedRun(p, runId), { ...before, state: 'ABANDONED' });
    assert.equal(await p.redis.get(Keys.active('t2_alice')), undefined);
    assert.equal(p.redis.controls.ttlOf(Keys.run(runId)), before.finishAt + DAY_MS, 'abandoning never extends retention');
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), Keys.run(runId)), before.finishAt + DAY_MS);
    assert.ok(p.log.entries.some((e) => e.action === 'run.abandon' && e.status === 'ok' && e.runId === runId));
  });

  it('answers a repeated abandon the same way without writing again (lost-response retry)', async () => {
    const { p, app, runId } = await withRun();
    assert.equal((await abandon(app, { runId })).status, 200);
    const after = await p.redis.get(Keys.run(runId));
    const logged = p.log.entries.length;
    const again = await abandon(app, { runId });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { runId, state: 'ABANDONED' });
    assert.equal(await p.redis.get(Keys.run(runId)), after);
    assert.equal(p.log.entries.length, logged);
  });

  it("refuses another player's run without changing it (R03)", async () => {
    const { p, app, as, runId } = await withRun();
    const before = await p.redis.get(Keys.run(runId));
    as('t2_mallory');
    const res = await abandon(app, { runId });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, {
      code: 'RUN_OWNER_MISMATCH',
      message: 'You can only abandon your own ranked round.',
      retryable: false,
    });
    assert.equal(await p.redis.get(Keys.run(runId)), before);
    assert.equal(await p.redis.get(Keys.active('t2_alice')), runId);
  });

  it('reports an unknown or corrupt run as not found', async () => {
    const { p, app } = await withRun();
    const missing = await abandon(app, { runId: 'run99999999999999999999' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'RUN_NOT_FOUND');
    await p.redis.set(Keys.run('run88888888888888888888'), '{"state":"ISSUED"');
    assert.equal((await abandon(app, { runId: 'run88888888888888888888' })).body.code, 'RUN_NOT_FOUND');
  });

  it('refuses a run that was already submitted, verified or expired', async () => {
    for (const state of ['VERIFYING', 'ACCEPTED', 'REJECTED', 'EXPIRED'] as const) {
      const { p, app, runId } = await withRun();
      const run = await storedRun(p, runId);
      const changed = JSON.stringify({ ...run, state });
      await p.redis.set(Keys.run(runId), changed);
      const res = await abandon(app, { runId });
      assert.equal(res.status, 409, state);
      assert.deepEqual([res.body.code, res.body.retryable], ['CONFLICT', false]);
      assert.equal(await p.redis.get(Keys.run(runId)), changed);
      assert.equal(await p.redis.get(Keys.active('t2_alice')), runId);
    }
  });

  it('leaves the pointer alone when it already references a newer run', async () => {
    const { p, app, runId: old } = await withRun();
    p.clock.set(NOON + 78_001);
    const newer = await call<RunStartResponse>(app, 'POST', '/api/runs/start');
    assert.equal(newer.status, 200);
    const res = await abandon(app, { runId: old });
    assert.equal(res.status, 200);
    assert.equal((await storedRun(p, old)).state, 'ABANDONED');
    assert.equal(await p.redis.get(Keys.active('t2_alice')), newer.body.runId);
  });

  it('frees the slot so the player can start again', async () => {
    const { app, runId } = await withRun();
    assert.equal((await call<ApiError>(app, 'POST', '/api/runs/start')).body.code, 'RUN_ACTIVE');
    await abandon(app, { runId });
    const next = await call<RunStartResponse>(app, 'POST', '/api/runs/start');
    assert.equal(next.status, 200);
    assert.notEqual(next.body.runId, runId);
  });

  it('requires sign-in before reading the body', async () => {
    const { p, app, as, runId } = await withRun();
    as(undefined);
    for (const body of [{ runId }, 'not json']) {
      const res = await abandon(app, body);
      assert.equal(res.status, 401);
      assert.equal(res.body.code, 'AUTH_REQUIRED');
    }
    assert.equal((await storedRun(p, runId)).state, 'ISSUED');
  });

  it('accepts exactly { runId } and rejects anything else as INPUT_INVALID', async () => {
    const { p, app, runId } = await withRun();
    const bad: unknown[] = [
      'not json',
      '',
      [],
      null,
      {},
      { runId: 42 },
      { runId: 'short' },
      { runId: '../../../etc/passwd/xxxxxxxx' },
      { runId, userId: 't2_alice' },
      JSON.stringify({ runId: `${'a'.repeat(600)}` }),
    ];
    for (const body of bad) {
      const res = await abandon(app, body === null ? 'null' : body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
      assert.equal(res.body.code, 'INPUT_INVALID');
    }
    assert.equal((await storedRun(p, runId)).state, 'ISSUED');
  });

  it('reports exhausted transaction conflicts as retryable STORAGE_UNAVAILABLE', async () => {
    const { p, runId } = await withRun();
    const contended = createApp({
      ...p,
      redis: {
        ...p.redis,
        watch: async (...keys) => {
          const tx = await p.redis.watch(...keys);
          await p.redis.set(Keys.active('t2_alice'), runId, { expireAtMs: NOON + 90_000 });
          return tx;
        },
      },
    });
    const res = await abandon(contended, { runId });
    assert.equal(res.status, 503);
    assert.deepEqual([res.body.code, res.body.retryable, res.body.retryAfterMs], ['STORAGE_UNAVAILABLE', true, 1_000]);
    assert.equal((await storedRun(p, runId)).state, 'ISSUED');
  });
});
