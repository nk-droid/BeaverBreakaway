import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { RUN_ID_PATTERN, type ApiError, type RunStartResponse } from '../../src/shared/contracts/api.ts';
import {
  postDataFor,
  withContentHash,
  type DailyManifest,
  type DailyPostData,
} from '../../src/shared/contracts/manifest.ts';
import type { RedisPort } from '../../src/shared/contracts/platform.ts';
import { Keys, RATE_LIMITS, type ChallengeRecord, type PostRecord, type RunRecord } from '../../src/shared/contracts/storage.ts';
import {
  DAY_MS,
  PROCESSING_DEADLINE_MS,
  addDays,
  dailyNumber,
  dayWindow,
  isoOf,
  type DayKey,
} from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';

// ------------------------------------------------------------ fixtures

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;
const LAUNCH: DayKey = '2026-12-04';
const TODAY: DayKey = '2026-12-10';
const YESTERDAY = addDays(TODAY, -1);
const TODAY_WINDOW = dayWindow(TODAY);
/** Noon UTC; also the start of a 10-minute rate-limit window. */
const NOON = TODAY_WINDOW.opensAt + 12 * 3_600_000;

/** The m0 fixture re-dated to `day` and re-hashed. */
const manifestFor = (day: DayKey): DailyManifest => {
  const { contentHash: _old, ...body } = FIXTURE;
  const win = dayWindow(day);
  return withContentHash({
    ...body,
    challengeId: `bb-${day}`,
    dailyNumber: dailyNumber(LAUNCH, day),
    dayKey: day,
    title: `Day ${day}`,
    opensAt: isoOf(win.opensAt),
    closesAt: isoOf(win.closesAt),
  });
};

type Seeded = { manifest: DailyManifest; postId: string; postData: DailyPostData };

/** Seeds what daily publishing (A50) writes: the frozen challenge, the day index and the post record. */
const seedDay = async (
  p: TestPlatform,
  day: DayKey,
  options: { challenge?: boolean; voided?: ChallengeRecord['voided']; post?: Partial<PostRecord> } = {}
): Promise<Seeded> => {
  const manifest = manifestFor(day);
  if (options.challenge !== false) {
    const record: ChallengeRecord = { manifest, frozenAt: dayWindow(day).opensAt + 2_000, voided: options.voided ?? null };
    await p.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify(record));
  }
  await p.redis.hSet(Keys.dayChallenge(), { [day]: manifest.challengeId });
  const postId = `t3_${day.replaceAll('-', '')}`;
  const post: PostRecord = {
    postId,
    dayKey: day,
    challengeId: manifest.challengeId,
    contentHash: manifest.contentHash,
    rulesVersion: manifest.rulesVersion,
    canonical: true,
    removedAt: null,
    ...options.post,
  };
  await p.redis.set(Keys.post(postId), JSON.stringify(post));
  return { manifest, postId, postData: postDataFor(manifest) };
};

const visit = (p: TestPlatform, seeded: Pick<Seeded, 'postId' | 'postData'>, userId?: string): void =>
  p.as({ postId: seeded.postId, postData: seeded.postData, userId, username: userId ? `name_${userId}` : undefined });

const call = async <T>(app: Hono, method: 'GET' | 'POST', path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, body: (await res.json()) as T };
};

const start = (app: Hono, body?: unknown) => call<RunStartResponse & ApiError>(app, 'POST', '/api/runs/start', body);

const storedRun = async (p: TestPlatform, runId: string): Promise<RunRecord> =>
  JSON.parse((await p.redis.get(Keys.run(runId))) ?? 'null') as RunRecord;

const runKeys = (p: TestPlatform): string[] => p.redis.controls.keys(Keys.run(''));

const setup = (now = NOON) => {
  const p = createTestPlatform(now);
  return { p, app: createApp(p) };
};

// ------------------------------------------------------------ tests

describe('POST /api/runs/start: issuing a ranked run', () => {
  it('issues an ISSUED run bound to the canonical post and exact manifest', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    const res = await start(app);
    assert.equal(res.status, 200);
    const { runId } = res.body;
    assert.match(runId, RUN_ID_PATTERN);
    assert.deepEqual(res.body, {
      runId,
      challengeId: today.manifest.challengeId,
      contentHash: today.manifest.contentHash,
      rulesVersion: 'bb-rules-1',
      serverNow: isoOf(NOON),
      startAt: isoOf(NOON + 3_000),
      finishAt: isoOf(NOON + 63_000),
      submitBy: isoOf(NOON + 78_000),
      inputSamples: 600,
    } satisfies RunStartResponse);
    assert.deepEqual(await storedRun(p, runId), {
      runId,
      userId: 't2_alice',
      postId: today.postId,
      dayKey: TODAY,
      challengeId: today.manifest.challengeId,
      contentHash: today.manifest.contentHash,
      rulesVersion: 'bb-rules-1',
      issuedAt: NOON,
      startAt: NOON + 3_000,
      finishAt: NOON + 63_000,
      submitBy: NOON + 78_000,
      state: 'ISSUED',
      firstReceivedAt: null,
      inputHash: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      receipt: null,
      error: null,
    } satisfies RunRecord);
    assert.equal(await p.redis.get(Keys.active('t2_alice')), runId);
    assert.ok(p.log.entries.some((e) => e.action === 'run.start' && e.status === 'ok' && e.runId === runId));
    assert.ok(!JSON.stringify(p.log.entries).includes('t2_alice'), 'user IDs are never logged');
  });

  it('sets absolute expiry: the run at finish + 24 h (indexed), the pointer at submitBy + 30 s', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const { runId } = (await start(app)).body;
    const finishAt = NOON + 63_000;
    const submitBy = NOON + 78_000;
    assert.equal(p.redis.controls.ttlOf(Keys.run(runId)), finishAt + DAY_MS);
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), Keys.run(runId)), finishAt + DAY_MS);
    assert.equal(p.redis.controls.ttlOf(Keys.active('t2_alice')), submitBy + PROCESSING_DEADLINE_MS);
    p.clock.set(submitBy + PROCESSING_DEADLINE_MS);
    assert.equal(await p.redis.get(Keys.active('t2_alice')), undefined);
    p.clock.set(finishAt + DAY_MS - 1);
    assert.ok(await p.redis.get(Keys.run(runId)));
    p.clock.set(finishAt + DAY_MS);
    assert.equal(await p.redis.get(Keys.run(runId)), undefined);
  });

  it('ignores identity, post and challenge fields in the request body (R02)', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    const yesterday = await seedDay(p, YESTERDAY);
    visit(p, today, 't2_alice');
    const res = await start(app, {
      userId: 't2_mallory',
      postId: yesterday.postId,
      challengeId: yesterday.manifest.challengeId,
      dayKey: YESTERDAY,
      startAt: isoOf(NOON - 60_000),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.challengeId, today.manifest.challengeId);
    assert.equal(res.body.startAt, isoOf(NOON + 3_000));
    const run = await storedRun(p, res.body.runId);
    assert.deepEqual([run.userId, run.postId, run.dayKey], ['t2_alice', today.postId, TODAY]);
    assert.equal(await p.redis.get(Keys.active('t2_mallory')), undefined);
    assert.equal(await p.redis.get(Keys.rate('start', 't2_mallory', NOON)), undefined);
    assert.equal(await p.redis.get(Keys.rate('start', 't2_alice', NOON)), '1');
  });

  it('creates exactly one run for concurrent starts by the same user (R04)', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    let watches = 0;
    const watch = p.redis.watch;
    p.redis.watch = async (...keys) => {
      watches += 1;
      return watch(...keys);
    };
    const results = await Promise.all([start(app), start(app)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const refused = results.find((r) => r.status === 409);
    assert.equal(refused?.body.code, 'RUN_ACTIVE');
    assert.deepEqual(runKeys(p), [Keys.run(results.find((r) => r.status === 200)?.body.runId ?? '')]);
    assert.ok(watches >= 3, 'the losing request retried after a WATCH conflict');

    const burst = await Promise.all(Array.from({ length: 6 }, () => start(app)));
    assert.ok(burst.every((r) => r.status === 409 && r.body.code === 'RUN_ACTIVE'));
    assert.equal(runKeys(p).length, 1);
  });

  it('lets different users start concurrently without interfering', async () => {
    const { p } = setup();
    const today = await seedDay(p, TODAY);
    // One app per user so each concurrent request carries its own trusted identity.
    const apps = ['t2_a', 't2_b', 't2_c'].map((userId) =>
      createApp({ ...p, context: () => ({ ...p.context(), postId: today.postId, postData: today.postData, userId }) })
    );
    const results = await Promise.all(apps.map((own) => start(own)));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.equal(runKeys(p).length, 3);
    for (const userId of ['t2_a', 't2_b', 't2_c']) assert.ok(await p.redis.get(Keys.active(userId)));
  });
});

describe('POST /api/runs/start: one active run per user', () => {
  it('refuses a second start while the run can still be submitted, through submitBy inclusive', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const first = await start(app);
    p.clock.set(NOON + 78_000);
    const again = await start(app);
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, {
      code: 'RUN_ACTIVE',
      message: 'You already have a ranked round in progress. Finish or abandon it first.',
      retryable: false,
    });
    assert.equal(await p.redis.get(Keys.active('t2_alice')), first.body.runId);
  });

  it('clears a stale ISSUED run past submitBy and issues a new one', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const first = await start(app);
    const before = await storedRun(p, first.body.runId);
    p.clock.set(NOON + 78_001);
    const second = await start(app);
    assert.equal(second.status, 200);
    assert.notEqual(second.body.runId, first.body.runId);
    assert.equal(await p.redis.get(Keys.active('t2_alice')), second.body.runId);
    assert.deepEqual(await storedRun(p, first.body.runId), before, 'the stale run record itself is untouched');
    assert.ok(p.log.entries.some((e) => e.action === 'run.active.stale_cleared' && e.runId === first.body.runId));
  });

  it('keeps a VERIFYING run active until its processing deadline', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const first = await start(app);
    const run = await storedRun(p, first.body.runId);
    await p.redis.set(
      Keys.run(run.runId),
      JSON.stringify({ ...run, state: 'VERIFYING', firstReceivedAt: run.submitBy, inputHash: 'c'.repeat(64) })
    );
    p.clock.set(run.submitBy + PROCESSING_DEADLINE_MS - 1);
    assert.equal((await start(app)).body.code, 'RUN_ACTIVE');
    p.clock.set(run.submitBy + PROCESSING_DEADLINE_MS);
    assert.equal((await start(app)).status, 200);
  });

  it('replaces a pointer to a finished, foreign, missing or corrupt run', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const first = await start(app);
    const run = await storedRun(p, first.body.runId);
    await p.redis.set(Keys.run(run.runId), JSON.stringify({ ...run, state: 'ACCEPTED' }));
    const afterAccepted = await start(app);
    assert.equal(afterAccepted.status, 200);

    await p.redis.set(Keys.run(afterAccepted.body.runId), JSON.stringify({ ...run, runId: afterAccepted.body.runId, userId: 't2_bob' }));
    const afterForeign = await start(app);
    assert.equal(afterForeign.status, 200);

    await p.redis.del(Keys.run(afterForeign.body.runId));
    const afterMissing = await start(app);
    assert.equal(afterMissing.status, 200);

    await p.redis.set(Keys.active('t2_alice'), '{corrupt');
    const afterCorrupt = await start(app);
    assert.equal(afterCorrupt.status, 200);
    assert.equal(await p.redis.get(Keys.active('t2_alice')), afterCorrupt.body.runId);
  });

  it('reports exhausted transaction conflicts as retryable STORAGE_UNAVAILABLE', async () => {
    const { p } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    const contended: RedisPort = {
      ...p.redis,
      watch: async (...keys) => {
        const tx = await p.redis.watch(...keys);
        await p.redis.set(Keys.active('t2_alice'), 'run99999999999999999999', { expireAtMs: NOON + 1_000 });
        return tx;
      },
    };
    const res = await start(createApp({ ...p, redis: contended }));
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, {
      code: 'STORAGE_UNAVAILABLE',
      message: 'The game service is busy. Try again.',
      retryable: true,
      retryAfterMs: 1_000,
    });
    assert.deepEqual(runKeys(p), []);
  });

  it('reports a storage outage as retryable STORAGE_UNAVAILABLE', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    p.redis.controls.failNext(1_000);
    const res = await start(app);
    assert.equal(res.status, 503);
    assert.deepEqual([res.body.code, res.body.retryable], ['STORAGE_UNAVAILABLE', true]);
  });
});

describe('POST /api/runs/start: the post must be canonical and the challenge open', () => {
  const expectRefusal = async (app: Hono, status: number, code: string): Promise<void> => {
    const res = await start(app);
    assert.equal(res.status, status);
    assert.equal(res.body.code, code);
  };

  it('refuses unavailable challenges without substituting another', async () => {
    const { p, app } = setup();
    await seedDay(p, YESTERDAY);
    visit(p, await seedDay(p, TODAY, { challenge: false }), 't2_alice');
    await expectRefusal(app, 404, 'CHALLENGE_UNAVAILABLE');

    const today = await seedDay(p, TODAY);
    visit(p, { postId: today.postId, postData: { ...today.postData, contentHash: '0'.repeat(64) } }, 't2_alice');
    await expectRefusal(app, 404, 'CHALLENGE_UNAVAILABLE');

    visit(p, await seedDay(p, TODAY, { post: { canonical: false } }), 't2_alice');
    await expectRefusal(app, 404, 'CHALLENGE_UNAVAILABLE');

    p.as({ postId: undefined, postData: undefined });
    await expectRefusal(app, 404, 'CHALLENGE_UNAVAILABLE');
    assert.deepEqual(runKeys(p), []);
  });

  it('refuses a voided competition as closed', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY, { voided: { reason: 'defect', by: 't2_mod', at: NOON - 1 } }), 't2_alice');
    const res = await start(app);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, {
      code: 'DAILY_CLOSED',
      message: "Moderators voided this day's competition. Its results are not ranked.",
      retryable: false,
    });
    assert.deepEqual(p.redis.controls.keys(Keys.run('')), []);
  });
});

describe('POST /api/runs/start: midnight boundaries to the millisecond', () => {
  const { opensAt, closesAt } = TODAY_WINDOW;

  it('accepts a start whose assigned start is 1 ms before the close; it stays an old-day run', async () => {
    const { p, app } = setup(closesAt - 3_001);
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const res = await start(app);
    assert.equal(res.status, 200);
    assert.equal(res.body.startAt, isoOf(closesAt - 1));
    assert.equal(res.body.finishAt, isoOf(closesAt + 59_999));
    const run = await storedRun(p, res.body.runId);
    assert.deepEqual([run.dayKey, run.challengeId], [TODAY, `bb-${TODAY}`]);
  });

  it('refuses a start whose assigned start would be at or after the close', async () => {
    for (const now of [closesAt - 3_000, closesAt - 2_999, closesAt - 1]) {
      const { p, app } = setup(now);
      visit(p, await seedDay(p, TODAY), 't2_alice');
      const res = await start(app);
      assert.equal(res.status, 409, `at close - ${closesAt - now} ms`);
      assert.deepEqual([res.body.code, res.body.retryable], ['DAILY_CLOSED', false]);
    }
  });

  it('refuses ranked starts in grace and after finalization on the old post', async () => {
    for (const now of [closesAt, closesAt + 119_999, closesAt + 120_000, closesAt + DAY_MS]) {
      const { p, app } = setup(now);
      visit(p, await seedDay(p, TODAY), 't2_alice');
      assert.equal((await start(app)).body.code, 'DAILY_CLOSED');
    }
  });

  it('opens exactly at 00:00 UTC and not 1 ms before', async () => {
    const { p, app } = setup(opensAt - 1);
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    const early = await start(app);
    assert.equal(early.body.code, 'DAILY_CLOSED');
    assert.equal(early.body.message, "This daily challenge hasn't opened yet.");
    p.clock.set(opensAt);
    assert.equal((await start(app)).status, 200);
  });

  it("lets a player abandon a late old-day run to start today's challenge", async () => {
    const prior = dayWindow(YESTERDAY).closesAt;
    const { p, app } = setup(prior - 3_001);
    const yesterday = await seedDay(p, YESTERDAY);
    const today = await seedDay(p, TODAY);
    visit(p, yesterday, 't2_alice');
    const old = await start(app);
    assert.equal(old.status, 200);

    p.clock.set(prior + 10_000);
    visit(p, yesterday, 't2_alice');
    assert.equal((await start(app)).body.code, 'DAILY_CLOSED', 'the old post cannot start a new ranked run');
    visit(p, today, 't2_alice');
    assert.equal((await start(app)).body.code, 'RUN_ACTIVE', 'the old-day run still holds the slot');

    assert.equal((await call(app, 'POST', '/api/runs/abandon', { runId: old.body.runId })).status, 200);
    const fresh = await start(app);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.challengeId, `bb-${TODAY}`);
    assert.equal((await storedRun(p, old.body.runId)).dayKey, YESTERDAY, 'the old run stays tied to its own day');
  });
});

describe('POST /api/runs/start: rate limit of 12 per 10 minutes', () => {
  it('counts every start request and refuses the 13th with the wait until the next window', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY), 't2_alice');
    const statuses: number[] = [];
    for (let i = 0; i < RATE_LIMITS.start.max; i += 1) statuses.push((await start(app)).status);
    assert.deepEqual(statuses, [200, ...Array<number>(11).fill(409)]);

    const limited = await start(app);
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, {
      code: 'RATE_LIMITED',
      message: 'Too many ranked starts. Try again shortly.',
      retryable: true,
      retryAfterMs: RATE_LIMITS.start.windowMs,
    });
    p.clock.set(NOON + RATE_LIMITS.start.windowMs - 1);
    assert.deepEqual([(await start(app)).body.retryAfterMs], [1]);

    // Another player is unaffected.
    p.as({ userId: 't2_bob' });
    assert.equal((await start(app)).status, 200);

    p.as({ userId: 't2_alice' });
    p.clock.set(NOON + RATE_LIMITS.start.windowMs);
    assert.equal((await start(app)).status, 200, 'a new window; the old run is stale by now');
  });

  it('expires each window counter absolutely at the window end', async () => {
    const { p, app } = setup(NOON + 42_000);
    visit(p, await seedDay(p, TODAY), 't2_alice');
    await start(app);
    const key = Keys.rate('start', 't2_alice', NOON);
    assert.equal(await p.redis.get(key), '1');
    assert.equal(p.redis.controls.ttlOf(key), NOON + RATE_LIMITS.start.windowMs);
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), key), NOON + RATE_LIMITS.start.windowMs);
  });

  it('does not count logged-out requests against anyone', async () => {
    const { p, app } = setup();
    visit(p, await seedDay(p, TODAY));
    for (let i = 0; i < 20; i += 1) assert.equal((await start(app)).status, 401);
    assert.deepEqual(p.redis.controls.keys('bb:v1:rate:'), []);
  });
});
