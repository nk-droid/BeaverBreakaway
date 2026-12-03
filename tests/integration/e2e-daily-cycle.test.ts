import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import { runAutopilot } from '../../src/shared/challenges/autopilot.ts';
import { strategiesFor } from '../../src/shared/challenges/routes.ts';
import {
  dayStartMs,
  parseIso,
  type ArchiveResponse,
  type BootstrapResponse,
  type LeaderboardResponse,
  type ModBundledImportResponse,
  type RunStartResponse,
  type VerifiedReceipt,
} from '../../src/shared/contracts/index.ts';

/**
 * A80 cross-lane integration: one installation through two UTC days using
 * every lane's real routes on the fake platform. Publication (A50/A70) →
 * bootstrap and start (A30) → replay verification and ranking (A31) →
 * midnight rollover, archive, streaks and deletion (A60) with content (A40/A41).
 */

const DAY1 = '2026-12-05';
const DAY2 = '2026-12-06';
const MOD = { userId: 't2_mod', username: 'mod' };

type Res<T> = { status: number; body: T };

const call = async <T>(app: Hono, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Res<T>> => {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  const response = await app.request(path, init);
  return { status: response.status, body: (await response.json()) as T };
};

const setup = (): { p: TestPlatform; app: Hono } => {
  const p = createTestPlatform(Date.parse('2026-12-04T12:00:00.000Z'));
  p.reddit.moderators.add(MOD.userId);
  for (const name of ['alice', 'bob', 'cara', 'dan']) p.reddit.names.set(`t2_${name}`, name);
  return { p, app: createApp(p) };
};

const asMod = (p: TestPlatform): void => p.as({ ...MOD, postId: undefined, postData: undefined });

const asPlayer = (p: TestPlatform, name: string | null, post: { postId: string; postData: unknown }): void =>
  p.as({
    userId: name ? `t2_${name}` : undefined,
    username: name ?? undefined,
    postId: post.postId,
    postData: post.postData,
  });

/** Plays one ranked round with a named autopilot plan and submits it at finishAt. */
const playRanked = async (
  p: TestPlatform,
  app: Hono,
  strategy: number
): Promise<{ receipt: VerifiedReceipt; score: number }> => {
  const boot = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
  assert.equal(boot.status, 200);
  const manifest = boot.body.challenge!.manifest;
  const started = await call<RunStartResponse>(app, 'POST', '/api/runs/start', {});
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const plan = strategiesFor(manifest)[strategy]!;
  const run = runAutopilot(manifest, plan);
  const now = p.clock.now();
  p.clock.set(parseIso(started.body.finishAt)!);
  const submitted = await call<VerifiedReceipt>(app, 'POST', '/api/runs/submit', {
    runId: started.body.runId,
    contentHash: started.body.contentHash,
    rulesVersion: started.body.rulesVersion,
    frames: run.frames,
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.score, run.summary.score, 'the server derives the same score as the client engine');
  assert.equal(submitted.body.finalStateHash, run.summary.finalStateHash);
  p.clock.set(Math.max(now, p.clock.now()) + 1_000);
  return { receipt: submitted.body, score: run.summary.score };
};

const publish = async (p: TestPlatform, app: Hono): Promise<{ postId: string; postData: unknown }> => {
  const before = p.reddit.posts.length;
  const fired = await app.request('/internal/scheduler/publish-daily', { method: 'POST', body: '{}' });
  assert.equal(fired.status, 200);
  assert.equal(p.reddit.posts.length, before + 1, 'exactly one new post');
  const post = p.reddit.posts[0]!;
  return { postId: post.postId, postData: post.postData };
};

describe('daily cycle across every lane (A80)', () => {
  it('publishes, ranks verified runs, rolls over at midnight and deletes data consistently', async () => {
    const { p, app } = setup();

    // Install: settings default to publishing disabled.
    asMod(p);
    assert.equal((await app.request('/internal/triggers/install', { method: 'POST', body: '{}' })).status, 200);
    const status0 = await call<{ settings: { publishingEnabled: boolean } }>(app, 'GET', '/api/mod/status');
    assert.equal(status0.status, 200);
    assert.equal(status0.body.settings.publishingEnabled, false);

    // A non-moderator cannot touch moderator routes.
    p.as({ userId: 't2_alice', username: 'alice' });
    assert.equal((await call(app, 'POST', '/api/mod/settings', { publishingEnabled: true })).status, 403);

    // Moderator imports the bundled launch week and approves two exact hashes.
    asMod(p);
    const imported = await call<ModBundledImportResponse>(app, 'POST', '/api/mod/challenges/import-bundled', {});
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const hashFor = (day: string): string => {
      const hit = imported.body.results.find((r) => r.dayKey === day);
      assert.ok(hit?.contentHash, `bundled draft for ${day}`);
      assert.equal(hit.state, 'VALIDATED', 'imports are never auto-approved');
      return hit.contentHash;
    };
    for (const day of [DAY1, DAY2]) {
      const approved = await call(app, 'POST', '/api/mod/challenges/approve', { dayKey: day, contentHash: hashFor(day) });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
    }
    const enabled = await call(app, 'POST', '/api/mod/settings', { launchDay: DAY1, publishingEnabled: true });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));

    // Midnight UTC: the scheduled job publishes day 1; a repeat never posts twice.
    p.clock.set(dayStartMs(DAY1));
    const post1 = await publish(p, app);
    asMod(p);
    assert.equal((await app.request('/internal/scheduler/publish-daily', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await app.request('/internal/scheduler/watchdog', { method: 'POST', body: '{}' })).status, 200);
    assert.equal(p.reddit.posts.length, 1, 'duplicate cron and watchdog runs create no second post');

    // A logged-out visitor can bootstrap and practice but not start ranked.
    p.clock.set(dayStartMs(DAY1) + 3_600_000);
    asPlayer(p, null, post1);
    const guest = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
    assert.equal(guest.body.challenge?.competition.state, 'OPEN');
    assert.equal(guest.body.player.signedIn, false);
    assert.equal((await call(app, 'POST', '/api/runs/start', {})).status, 401);

    // Players: alice and bob tie on the same route, cara scores lower.
    const strategies = strategiesFor(guest.body.challenge!.manifest);
    const scores = strategies.map((plan) => runAutopilot(guest.body.challenge!.manifest, plan).summary.score);
    const best = scores.indexOf(Math.max(...scores));
    const worse = scores.findIndex((s) => s < scores[best]!);
    assert.ok(worse >= 0, 'strategies differ in score');
    asPlayer(p, 'alice', post1);
    const alice = await playRanked(p, app, best);
    asPlayer(p, 'bob', post1);
    await playRanked(p, app, best);
    asPlayer(p, 'cara', post1);
    const cara = await playRanked(p, app, worse);
    assert.ok(cara.score < alice.score);

    const board = await call<LeaderboardResponse>(app, 'GET', '/api/leaderboard');
    assert.equal(board.status, 200);
    assert.deepEqual(board.body.rows.map((r) => r.rank), [1, 1, 3], 'tied scores share competition rank');
    assert.equal(board.body.participants, 3);
    assert.deepEqual(board.body.me, { rank: 3, score: cara.score });
    assert.equal((await checkRankingInvariants(p, DAY1)).ok, true);

    // Midnight: day 2 publishes; the day-1 post keeps its own challenge, practice only.
    p.clock.set(dayStartMs(DAY2));
    asMod(p);
    const post2 = await publish(p, app);
    p.clock.set(dayStartMs(DAY2) + 200_000);
    asPlayer(p, 'alice', post1);
    const old = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
    assert.equal(old.body.challenge?.manifest.dayKey, DAY1, 'an old post never shows today\'s map (D06)');
    assert.equal(old.body.challenge?.competition.state, 'FINAL');
    assert.equal(old.body.features.ranked, false);
    assert.equal((await call(app, 'POST', '/api/runs/start', {})).status, 409);

    // Alice plays day 2 on the new post: a two-day streak.
    asPlayer(p, 'alice', post2);
    await playRanked(p, app, 0);
    const today = await call<BootstrapResponse>(app, 'GET', '/api/bootstrap');
    assert.equal(today.body.challenge?.manifest.dayKey, DAY2);
    assert.deepEqual(today.body.player.streak, { current: 2, longest: 2 });

    // The archive lists both real days and nothing invented.
    const archive = await call<ArchiveResponse>(app, 'GET', '/api/archive');
    assert.deepEqual(archive.body.entries.map((e) => e.dayKey), [DAY2, DAY1]);
    assert.equal(archive.body.entries.find((e) => e.dayKey === DAY1)?.myBest, alice.score);

    // Bob deletes his data: day-1 rankings stay consistent and he disappears.
    asPlayer(p, 'bob', post1);
    const deleted = await call<{ deleted: boolean; pendingCleanup: boolean }>(app, 'POST', '/api/profile/delete', { confirm: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { deleted: true, pendingCleanup: false });
    asPlayer(p, 'alice', post1);
    const after = await call<LeaderboardResponse>(app, 'GET', '/api/leaderboard');
    assert.equal(after.body.participants, 2);
    assert.deepEqual(after.body.rows.map((r) => [r.rank, r.displayName]), [[1, 'alice'], [2, 'cara']]);
    assert.equal((await checkRankingInvariants(p, DAY1)).ok, true);
  });
});
