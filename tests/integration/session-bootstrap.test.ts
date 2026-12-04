import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { ApiError, BootstrapResponse, RunStartResponse } from '../../src/shared/contracts/api.ts';
import {
  postDataFor,
  withContentHash,
  type DailyManifest,
  type DailyPostData,
  type ManifestBody,
} from '../../src/shared/contracts/manifest.ts';
import { Keys, type ChallengeRecord, type PostRecord } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, addDays, dailyNumber, dayWindow, isoOf, type DayKey } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { LATE_START_GRACE_MS } from '../../src/server/services/bootstrap.ts';

// ------------------------------------------------------------ fixtures

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;
const LAUNCH: DayKey = '2026-12-04';
const TODAY: DayKey = '2026-12-10';
const YESTERDAY = addDays(TODAY, -1);
const NOON = dayWindow(TODAY).opensAt + 12 * 3_600_000;

/** The m0 fixture re-dated to `day` and re-hashed. */
const manifestFor = (day: DayKey, overrides: Partial<ManifestBody> = {}): DailyManifest => {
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
    ...overrides,
  });
};

type Seeded = { manifest: DailyManifest; postId: string; postData: DailyPostData };
type SeedOptions = {
  manifest?: DailyManifest;
  /** Raw stored challenge value; null stores none. */
  challengeJson?: string | null;
  frozenAt?: number;
  voided?: ChallengeRecord['voided'];
  post?: Partial<PostRecord>;
};

/** Seeds what daily publishing (A50) writes: the frozen challenge, the day index and the post record. */
const seedDay = async (p: TestPlatform, day: DayKey, options: SeedOptions = {}): Promise<Seeded> => {
  const manifest = options.manifest ?? manifestFor(day);
  const record: ChallengeRecord = {
    manifest,
    frozenAt: options.frozenAt ?? dayWindow(day).opensAt + 2_000,
    voided: options.voided ?? null,
  };
  if (options.challengeJson !== null) {
    await p.redis.set(Keys.challenge(manifest.challengeId), options.challengeJson ?? JSON.stringify(record));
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

/** Opens a post as `userId`, or logged out. */
const visit = (p: TestPlatform, seeded: Pick<Seeded, 'postId' | 'postData'>, userId?: string): void =>
  p.as({ postId: seeded.postId, postData: seeded.postData, userId, username: userId ? `name_${userId}` : undefined });

const call = async <T>(app: Hono, method: 'GET' | 'POST', path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
};

const bootstrap = async (app: Hono) => {
  const res = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
  assert.equal(res.status, 200);
  return res.body;
};

const setup = (now = NOON) => {
  const p = createTestPlatform(now);
  return { p, app: createApp(p) };
};

// ------------------------------------------------------------ tests

describe('GET /api/bootstrap: the open daily post', () => {
  it('works logged out (R01): full challenge, open competition, ranked offered, empty player view', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    let moderatorChecks = 0;
    const isModerator = p.reddit.isModerator;
    p.reddit.isModerator = async (userId) => {
      moderatorChecks += 1;
      return isModerator(userId);
    };
    visit(p, today);
    const res = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const win = dayWindow(TODAY);
    assert.deepEqual(res.body, {
      serverNow: isoOf(NOON),
      nextDayAt: isoOf(win.closesAt),
      post: { postId: today.postId, kind: 'daily', canonical: true },
      challenge: {
        manifest: today.manifest,
        competition: {
          state: 'OPEN',
          dayKey: TODAY,
          dailyNumber: 7,
          opensAt: isoOf(win.opensAt),
          closesAt: isoOf(win.closesAt),
          finalizesAt: isoOf(win.finalizesAt),
          participants: 0,
          voidReason: null,
          lateStart: false,
        },
      },
      unavailable: null,
      practiceAlternative: null,
      player: {
        signedIn: false,
        isModerator: false,
        displayName: null,
        best: null,
        rank: null,
        streak: null,
        activeRun: null,
      },
      features: { ranked: true, archive: true, share: true, moderator: false },
    } satisfies BootstrapResponse);
    assert.equal(moderatorChecks, 0, 'the moderator check is only made for a signed-in caller');
  });

  it('checks moderator status server-side only for a signed-in caller', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    p.reddit.moderators.add('t2_mod');
    visit(p, today, 't2_mod');
    const mod = await bootstrap(app);
    assert.deepEqual(
      [mod.player.signedIn, mod.player.isModerator, mod.player.displayName, mod.features.moderator],
      [true, true, 'name_t2_mod', true]
    );
    visit(p, today, 't2_alice');
    const player = await bootstrap(app);
    assert.deepEqual([player.player.isModerator, player.features.moderator], [false, false]);
  });

  it('treats a failing moderator lookup as not a moderator and still answers', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    p.reddit.isModerator = async () => {
      throw new Error('reddit down');
    };
    visit(p, today, 't2_alice');
    const body = await bootstrap(app);
    assert.equal(body.player.isModerator, false);
    assert.equal(body.challenge?.manifest.challengeId, today.manifest.challengeId);
    assert.ok(p.log.entries.some((e) => e.action === 'bootstrap.moderator' && e.status === 'error'));
  });

  it("reports the caller's live active run and drops it once abandoned or stale", async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    const started = await call<RunStartResponse>(app, 'POST', '/api/runs/start');
    assert.equal(started.status, 200);
    const withRun = await bootstrap(app);
    assert.deepEqual(withRun.player.activeRun, {
      runId: started.body.runId,
      challengeId: today.manifest.challengeId,
      dayKey: today.manifest.dayKey,
      state: 'ISSUED',
      startAt: started.body.startAt,
      finishAt: started.body.finishAt,
      submitBy: started.body.submitBy,
      receipt: null,
      error: null,
    });
    // Another user sees nothing of it.
    visit(p, today, 't2_bob');
    assert.equal((await bootstrap(app)).player.activeRun, null);
    // Past submitBy the ISSUED run can no longer be submitted: not reported.
    visit(p, today, 't2_alice');
    p.clock.set(NOON + 78_001);
    assert.equal((await bootstrap(app)).player.activeRun, null);
    p.clock.set(NOON);
    const abandoned = await call(app, 'POST', '/api/runs/abandon', { runId: started.body.runId });
    assert.equal(abandoned.status, 200);
    assert.equal((await bootstrap(app)).player.activeRun, null);
  });

  it('ignores query parameters that try to redirect the challenge', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    await seedDay(p, YESTERDAY);
    visit(p, today);
    const res = await call<BootstrapResponse>(
      app,
      'GET',
      `/api/bootstrap?postId=t3_${YESTERDAY.replaceAll('-', '')}&challengeId=bb-${YESTERDAY}&dayKey=${YESTERDAY}`
    );
    assert.equal(res.body.challenge?.manifest.challengeId, today.manifest.challengeId);
  });

  it('marks a challenge frozen after the grace period as a late start', async () => {
    const { p, app } = setup();
    const opensAt = dayWindow(TODAY).opensAt;
    const onTime = await seedDay(p, TODAY, { frozenAt: opensAt + LATE_START_GRACE_MS });
    visit(p, onTime);
    assert.equal((await bootstrap(app)).challenge?.competition.lateStart, false);
    const late = await seedDay(p, TODAY, { frozenAt: opensAt + LATE_START_GRACE_MS + 1 });
    visit(p, late);
    assert.equal((await bootstrap(app)).challenge?.competition.lateStart, true);
  });
});

describe('GET /api/bootstrap: an old post (D06)', () => {
  it("keeps yesterday's own challenge, in grace then final, practice only", async () => {
    const closesAt = dayWindow(YESTERDAY).closesAt;
    const { p, app } = setup(closesAt + 119_999);
    const yesterday = await seedDay(p, YESTERDAY);
    await seedDay(p, TODAY);
    visit(p, yesterday, 't2_alice');
    const grace = await bootstrap(app);
    assert.deepEqual(grace.challenge?.manifest, yesterday.manifest);
    assert.equal(grace.challenge?.competition.state, 'GRACE');
    assert.equal(grace.unavailable, null);
    assert.equal(grace.practiceAlternative, null);
    assert.deepEqual(grace.features, { ranked: false, archive: true, share: true, moderator: false });

    p.clock.set(closesAt + 120_000);
    const final = await bootstrap(app);
    assert.equal(final.challenge?.manifest.challengeId, yesterday.manifest.challengeId);
    assert.equal(final.challenge?.competition.state, 'FINAL');
    assert.equal(final.features.ranked, false);
    assert.equal(final.nextDayAt, isoOf(dayWindow(TODAY).closesAt));
  });

  it("offers ranked (live, D-037) only while the day's last round can still be joined", async () => {
    const closesAt = dayWindow(TODAY).closesAt;
    // The last round starts a minute before the close; joining it closes 3 s earlier.
    const { p, app } = setup(closesAt - 63_000);
    const today = await seedDay(p, TODAY);
    visit(p, today);
    assert.equal((await bootstrap(app)).features.ranked, true);
    p.clock.set(closesAt - 62_999);
    const late = await bootstrap(app);
    assert.equal(late.challenge?.competition.state, 'OPEN');
    assert.equal(late.features.ranked, false);
  });

  it('shows a post published before its day as scheduled, not ranked', async () => {
    const { p, app } = setup(dayWindow(TODAY).opensAt - 1);
    const today = await seedDay(p, TODAY);
    visit(p, today);
    const body = await bootstrap(app);
    assert.equal(body.challenge?.competition.state, 'SCHEDULED');
    assert.equal(body.features.ranked, false);
  });
});

describe('GET /api/bootstrap: unavailable challenges are never substituted', () => {
  const expectUnavailable = (body: BootstrapResponse, reason: string): void => {
    assert.equal(body.unavailable?.reason, reason);
    assert.ok((body.unavailable?.message.length ?? 0) > 0);
    assert.equal(body.challenge, null, 'no challenge is substituted');
    assert.equal(body.features.ranked, false);
    assert.equal(body.features.share, false);
  };

  it('reports a missing manifest and offers the latest other playable challenge', async () => {
    const { p, app } = setup();
    await seedDay(p, addDays(TODAY, -2));
    await seedDay(p, YESTERDAY);
    const broken = await seedDay(p, TODAY, { challengeJson: null });
    visit(p, broken);
    const body = await bootstrap(app);
    expectUnavailable(body, 'MANIFEST_MISSING');
    assert.deepEqual(body.post, { postId: broken.postId, kind: 'daily', canonical: true });
    assert.deepEqual(body.practiceAlternative, { challengeId: `bb-${YESTERDAY}`, dayKey: YESTERDAY, title: `Day ${YESTERDAY}` });
  });

  it('reports a tampered manifest as invalid and logs it', async () => {
    const { p, app } = setup();
    const manifest = manifestFor(TODAY);
    const tampered = { manifest: { ...manifest, logs: manifest.logs.slice(1) }, frozenAt: 1, voided: null };
    const broken = await seedDay(p, TODAY, { manifest, challengeJson: JSON.stringify(tampered) });
    visit(p, broken);
    expectUnavailable(await bootstrap(app), 'MANIFEST_INVALID');
    assert.ok(p.log.entries.some((e) => e.action === 'storage.read' && e.error?.includes('contentHash')));
  });

  it('reports an unreadable challenge record as invalid', async () => {
    const { p, app } = setup();
    const broken = await seedDay(p, TODAY, { challengeJson: '{"manifest": {"title": "trunc' });
    visit(p, broken);
    expectUnavailable(await bootstrap(app), 'MANIFEST_INVALID');
  });

  it('reports a frozen manifest that differs from its post reference as invalid', async () => {
    const { p, app } = setup();
    const other = manifestFor(TODAY, { title: 'A different revision' });
    const seeded = await seedDay(p, TODAY);
    await p.redis.set(Keys.challenge(other.challengeId), JSON.stringify({ manifest: other, frozenAt: 1, voided: null }));
    visit(p, seeded);
    expectUnavailable(await bootstrap(app), 'MANIFEST_INVALID');
  });

  it('reports an unsupported rules version without substituting current rules (D08)', async () => {
    const { p, app } = setup();
    const manifest = manifestFor(TODAY);
    const old = { manifest: { ...manifest, rulesVersion: 'bb-rules-0' }, frozenAt: 1, voided: null };
    const broken = await seedDay(p, TODAY, { manifest, challengeJson: JSON.stringify(old) });
    visit(p, broken);
    expectUnavailable(await bootstrap(app), 'RULES_UNSUPPORTED');
  });

  it('reports post data that does not match the stored reference as not canonical', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, { postId: today.postId, postData: { ...today.postData, contentHash: 'f'.repeat(64) } });
    const body = await bootstrap(app);
    expectUnavailable(body, 'NOT_CANONICAL');
    assert.deepEqual(body.post, { postId: today.postId, kind: 'daily', canonical: false });
    visit(p, { postId: today.postId, postData: { ...today.postData, extra: true } as DailyPostData });
    expectUnavailable(await bootstrap(app), 'NOT_CANONICAL');
  });

  it('reports a daily reference without a stored post record as not canonical', async () => {
    const { p, app } = setup();
    await seedDay(p, YESTERDAY);
    const today = await seedDay(p, TODAY);
    visit(p, { postId: 't3_lookalike', postData: today.postData });
    const body = await bootstrap(app);
    expectUnavailable(body, 'NOT_CANONICAL');
    assert.deepEqual(body.post, { postId: 't3_lookalike', kind: 'daily', canonical: false });
    // The referenced challenge is excluded; another one is offered for practice.
    assert.equal(body.practiceAlternative?.challengeId, `bb-${YESTERDAY}`);
  });

  it('reports duplicate and removed posts as not canonical', async () => {
    const { p, app } = setup();
    const duplicate = await seedDay(p, TODAY, { post: { canonical: false } });
    visit(p, duplicate);
    expectUnavailable(await bootstrap(app), 'NOT_CANONICAL');
    const removed = await seedDay(p, TODAY, { post: { removedAt: NOON - 1 } });
    visit(p, removed);
    expectUnavailable(await bootstrap(app), 'NOT_CANONICAL');
  });

  it('reports a non-daily post and a request without a post as having no challenge', async () => {
    const { p, app } = setup();
    await seedDay(p, YESTERDAY);
    p.as({ postId: 't3_probe', postData: { kind: 'probe' } });
    const probe = await bootstrap(app);
    expectUnavailable(probe, 'NO_CHALLENGE');
    assert.deepEqual(probe.post, { postId: 't3_probe', kind: 'other', canonical: false });
    p.as({ postId: undefined, postData: undefined });
    const none = await bootstrap(app);
    expectUnavailable(none, 'NO_CHALLENGE');
    assert.equal(none.post, null);
    assert.equal(none.practiceAlternative?.dayKey, YESTERDAY);
  });

  it('keeps a voided challenge visible with its reason, unranked', async () => {
    const { p, app } = setup();
    await seedDay(p, YESTERDAY);
    const voided = await seedDay(p, TODAY, { voided: { reason: 'Bridge cost defect', by: 't2_mod', at: NOON - 5 } });
    visit(p, voided);
    const body = await bootstrap(app);
    assert.equal(body.unavailable?.reason, 'VOIDED');
    assert.equal(body.challenge?.competition.state, 'VOID');
    assert.equal(body.challenge?.competition.voidReason, 'Bridge cost defect');
    assert.deepEqual(body.features, { ranked: false, archive: true, share: false, moderator: false });
    assert.equal(body.practiceAlternative?.challengeId, `bb-${YESTERDAY}`);
  });

  it('never offers a future day, a voided day or a broken day as the practice alternative', async () => {
    const { p, app } = setup();
    await seedDay(p, addDays(TODAY, -3));
    await seedDay(p, addDays(TODAY, -2), { voided: { reason: 'defect', by: 't2_mod', at: 1 } });
    await seedDay(p, YESTERDAY, { challengeJson: 'garbage' });
    await seedDay(p, addDays(TODAY, 1));
    const broken = await seedDay(p, TODAY, { challengeJson: null });
    visit(p, broken);
    assert.deepEqual((await bootstrap(app)).practiceAlternative, {
      challengeId: `bb-${addDays(TODAY, -3)}`,
      dayKey: addDays(TODAY, -3),
      title: `Day ${addDays(TODAY, -3)}`,
    });
  });

  it('degrades to STORAGE_UNAVAILABLE with a coherent response during an outage', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, today, 't2_alice');
    p.redis.controls.failNext(1_000);
    const body = await bootstrap(app);
    assert.equal(body.unavailable?.reason, 'STORAGE_UNAVAILABLE');
    assert.equal(body.challenge, null);
    assert.deepEqual(body.post, { postId: today.postId, kind: 'daily', canonical: false });
    assert.deepEqual(body.features, { ranked: false, archive: false, share: false, moderator: false });
    assert.deepEqual([body.player.signedIn, body.player.activeRun, body.practiceAlternative], [true, null, null]);
    assert.equal(body.nextDayAt, isoOf(dayWindow(TODAY).opensAt + DAY_MS));
  });
});

describe('POST /api/runs/start from bootstrap state (R01)', () => {
  it('requires sign-in for ranked play while logged-out bootstrap still works', async () => {
    const { p, app } = setup();
    const today = await seedDay(p, TODAY);
    visit(p, today);
    assert.equal((await bootstrap(app)).features.ranked, true);
    const res = await call<ApiError>(app, 'POST', '/api/runs/start');
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { code: 'AUTH_REQUIRED', message: 'Sign in to Reddit to play ranked', retryable: false });
    assert.deepEqual(p.redis.controls.keys('bb:v1:run'), []);
    assert.deepEqual(p.redis.controls.keys('bb:v1:rate'), []);
  });
});
