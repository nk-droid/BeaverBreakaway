import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/server/app.ts';
import type { TestPlatform } from '../../src/server/platform/fakes.ts';
import { createModRoutes } from '../../src/server/routes/mod.ts';
import type { ApiError } from '../../src/shared/contracts/api.ts';
import { addDays } from '../../src/shared/contracts/time.ts';
import { LAUNCH, MOD_ID, at, manifestFor, setup } from './ops-helpers.ts';
import { call } from './ranking-support.ts';

const TODAY = LAUNCH;
const manifest = manifestFor(addDays(TODAY, 1));

/** Every /api/mod/* route, each with a body that would act if authority were trusted. */
const ROUTES: ['GET' | 'POST', string, unknown?][] = [
  ['GET', '/api/mod/status'],
  ['GET', `/api/mod/content/${manifest.contentHash}`],
  ['GET', `/api/mod/leaderboard?day=${TODAY}`],
  ['POST', '/api/mod/challenges/import', { manifest }],
  ['POST', '/api/mod/challenges/import-bundled', {}],
  ['POST', '/api/mod/challenges/prepare', { days: 7 }],
  ['POST', '/api/mod/challenges/approve', { dayKey: manifest.dayKey, contentHash: manifest.contentHash }],
  ['POST', '/api/mod/daily/ensure', { dayKey: TODAY }],
  ['POST', '/api/mod/daily/reconcile', { dayKey: TODAY, action: 'retry-create' }],
  ['POST', '/api/mod/daily/void', { dayKey: TODAY, reason: 'not a moderator' }],
  ['POST', '/api/mod/leaderboard/exclude', { dayKey: TODAY, userId: 't2_victim', reason: 'not a moderator', restore: false }],
  ['POST', '/api/mod/settings', { publishingEnabled: true, launchDay: TODAY }],
];

/** Everything a client might send to claim authority. None of it may count. */
const FORGED = { isModerator: true, role: 'moderator', userId: MOD_ID, moderator: true };

const snapshot = async (p: TestPlatform): Promise<string> => {
  const keys = p.redis.controls.keys('');
  const values: string[] = [];
  for (const key of keys) {
    const value = await p.redis.get(key).catch(async () => JSON.stringify(await p.redis.hGetAll(key).catch(() => p.redis.zRange(key, 0, -1))));
    values.push(`${key}=${value}`);
  }
  return values.join('\n');
};

describe('A70 moderator authority', () => {
  for (const [label, userId] of [['signed out', undefined], ['a player', 't2_player']] as const) {
    it(`refuses every route to ${label} with MOD_REQUIRED and changes nothing`, async () => {
      const p = await setup(at(TODAY, 9), [TODAY], { publishingEnabled: false });
      const app = createModRoutes(p, { bundledDrafts: async () => [manifest] });
      p.as({ userId, username: userId ? 'player' : undefined });
      const before = await snapshot(p);
      for (const [method, path, body] of ROUTES) {
        const forged = body === undefined ? undefined : { ...(body as object), ...FORGED };
        for (const payload of [body, forged]) {
          const reply = await call<ApiError>(app, method, path, payload);
          assert.equal(reply.status, 403, `${method} ${path}`);
          assert.equal(reply.body.code, 'MOD_REQUIRED', `${method} ${path}`);
        }
      }
      assert.equal(await snapshot(p), before);
      assert.equal(p.reddit.createCalls, 0);
    });
  }

  it('checks the platform on every request, so a removed moderator loses access at once', async () => {
    const p = await setup(at(TODAY, 9), []);
    p.as({ userId: MOD_ID });
    const app = createApp(p);
    let checks = 0;
    const isModerator = p.reddit.isModerator;
    p.reddit.isModerator = async (id) => {
      checks += 1;
      return isModerator(id);
    };
    assert.equal((await call(app, 'GET', '/api/mod/status')).status, 200);
    assert.equal((await call(app, 'GET', '/api/mod/status')).status, 200);
    assert.equal(checks, 2);
    p.reddit.moderators.delete(MOD_ID);
    assert.equal((await call<ApiError>(app, 'GET', '/api/mod/status')).body.code, 'MOD_REQUIRED');
  });

  it('authority comes from the trusted context, never from the request', async () => {
    const p = await setup(at(TODAY, 9), []);
    p.as({ userId: 't2_player' });
    const asked: string[] = [];
    const isModerator = p.reddit.isModerator;
    p.reddit.isModerator = async (id) => {
      asked.push(id);
      return isModerator(id);
    };
    const app = createApp(p);
    await call(app, 'POST', '/api/mod/settings', { publishingEnabled: true, ...FORGED });
    assert.deepEqual(asked, ['t2_player']);
    // A moderator's forged extra fields are rejected rather than ignored.
    p.as({ userId: MOD_ID });
    const reply = await call<ApiError>(app, 'POST', '/api/mod/daily/ensure', { dayKey: TODAY, isModerator: true });
    assert.equal(reply.body.message, 'Unknown field: isModerator');
  });

  it('rejects malformed bodies before acting', async () => {
    const p = await setup(at(TODAY, 9), []);
    p.as({ userId: MOD_ID });
    const app = createApp(p);
    for (const body of ['not json', '[1,2]', JSON.stringify({ manifest, extra: 1 })]) {
      const reply = await call<ApiError>(app, 'POST', '/api/mod/challenges/import', body);
      assert.equal(reply.body.code, 'INPUT_INVALID', body.slice(0, 20));
    }
    const long = JSON.stringify({ dayKey: TODAY, reason: 'x'.repeat(3000) });
    assert.equal((await call<ApiError>(app, 'POST', '/api/mod/daily/void', long)).body.message, 'Request is too large');
    assert.equal((await call<ApiError>(app, 'GET', '/api/mod/leaderboard?page=0')).body.code, 'INPUT_INVALID');
  });
});
