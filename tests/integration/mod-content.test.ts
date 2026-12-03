import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app.ts';
import type { TestPlatform } from '../../src/server/platform/fakes.ts';
import { createModRoutes } from '../../src/server/routes/mod.ts';
import { ensureDailyPublished } from '../../src/server/services/publication.ts';
import type { ApiError, ContentView, ModBundledImportResponse, ModImportResponse, ModStatus } from '../../src/shared/contracts/api.ts';
import { withContentHash, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { Keys, Retention, type AuditRecord, type ContentRecord } from '../../src/shared/contracts/storage.ts';
import { runCleanup } from '../../src/server/services/cleanup.ts';
import { addDays } from '../../src/shared/contracts/time.ts';
import { CRON, LAUNCH, MOD_ID, at, manifestFor, readContent, setup } from './ops-helpers.ts';
import { call } from './ranking-support.ts';

const TODAY = LAUNCH;
const TOMORROW = addDays(TODAY, 1);
const NOON = at(TODAY, 12);

const modApp = async (days: string[] = []): Promise<{ p: TestPlatform; app: Hono }> => {
  const p = await setup(NOON, days);
  p.as({ userId: MOD_ID, username: 'mod' });
  return { p, app: createApp(p) };
};

const importJson = (app: Hono, manifest: unknown) =>
  call<ModImportResponse & ApiError>(app, 'POST', '/api/mod/challenges/import', { manifest });
const approve = (app: Hono, dayKey: string, contentHash: string) =>
  call<{ status: string; replaced: string | null } & ApiError>(app, 'POST', '/api/mod/challenges/approve', { dayKey, contentHash });

const audits = async (p: TestPlatform): Promise<AuditRecord[]> => {
  const ids = await p.redis.zRange(Keys.auditIndex(), 0, -1);
  return (await p.redis.mGet(ids.map(({ member }) => Keys.audit(member)))).map((raw) => JSON.parse(raw ?? '{}') as AuditRecord);
};

describe('A70 content import (D04)', () => {
  it('validates a manifest, stores it by exact hash as VALIDATED and returns the route report', async () => {
    const { p, app } = await modApp();
    const manifest = manifestFor(TOMORROW);
    const reply = await importJson(app, manifest);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.contentHash, manifest.contentHash);
    assert.equal(reply.body.state, 'VALIDATED');
    assert.equal(reply.body.report.ok, true);
    assert.equal(reply.body.report.contentHash, manifest.contentHash);
    assert.ok(reply.body.report.routes.length >= 4, 'baseline routes were simulated');
    const stored = await readContent(p, manifest.contentHash);
    assert.equal(stored?.state, 'VALIDATED');
    assert.equal(stored?.importedBy, MOD_ID);
    assert.deepEqual(stored?.manifest, manifest);
    // Nothing is queued or approved by an import; it is indexed by hash and import time.
    assert.equal(await p.redis.hGet(Keys.queue(), TOMORROW), undefined);
    assert.equal(await p.redis.zScore(Keys.contentIndex(), manifest.contentHash), NOON);
    const [audit] = await audits(p);
    assert.equal(audit?.action, 'content.import');
    assert.match(audit?.detail ?? '', new RegExp(`hash=${manifest.contentHash}`));
  });

  it('rejects structural problems with field-level errors and stores nothing', async () => {
    const { p, app } = await modApp();
    const base = manifestFor(TOMORROW);
    const firstLog = base.logs[0];
    assert.ok(firstLog);
    const cases: [string, unknown, RegExp][] = [
      ['duplicate IDs', { ...base, logs: [...base.logs, { ...firstLog }] }, /logs\[\d+\]\.id: duplicate ID/],
      ['missing anchors', { ...base, bridges: base.bridges.map((b) => ({ ...b, anchors: [] })) }, /bridges\[0\]\.anchors: must have exactly two anchors/],
      ['invalid coordinates', { ...base, playerStart: { positionX: -5, positionY: 999_999 } }, /playerStart\.positionX/],
      ['tampered hash', { ...base, title: 'Edited after hashing' }, /contentHash: does not match content/],
      ['unknown field', { ...base, secret: true }, /secret: unknown field/],
      ['not an object', 'just text', /must be an object/],
    ];
    for (const [name, manifest, message] of cases) {
      const reply = await importJson(app, manifest);
      assert.equal(reply.status, 400, name);
      assert.equal(reply.body.code, 'INPUT_INVALID', name);
      assert.match(reply.body.message, message, name);
    }
    assert.deepEqual(p.redis.controls.keys(Keys.content('')), []);
    assert.deepEqual(await audits(p), []);
  });

  it('stores a map that fails design checks as DRAFT with its issues (overlapping bank and pickup zones)', async () => {
    const { app } = await modApp();
    const base = manifestFor(TOMORROW);
    const { contentHash: _h, ...body } = base;
    const firstLog = base.logs[0];
    assert.ok(firstLog);
    const overlapping = withContentHash({
      ...body,
      logs: [{ ...firstLog, positionX: base.lodge.positionX, positionY: base.lodge.positionY }, ...base.logs.slice(1)],
    });
    const reply = await importJson(app, overlapping);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.state, 'DRAFT');
    assert.equal(reply.body.report.ok, false);
    assert.ok(reply.body.report.issues.some((issue) => issue.severity === 'error' && issue.path.startsWith('logs[0]')));
  });

  it('refuses closed days and days too far ahead, and bounds the body', async () => {
    const { app } = await modApp();
    assert.match((await importJson(app, manifestFor(addDays(TODAY, -1), { dailyNumber: 1 }))).body.message, /already closed/);
    assert.match((await importJson(app, manifestFor(addDays(TODAY, 61)))).body.message, /at most 60 days ahead/);
    const huge = JSON.stringify({ manifest: { padding: 'x'.repeat(70_000) } });
    assert.equal((await call<ApiError>(app, 'POST', '/api/mod/challenges/import', huge)).body.message, 'Request is too large');
  });
});

describe('A70 approval binds the exact hash (D03)', () => {
  it('approves a validated hash for its own day and the publisher uses exactly it', async () => {
    const { p, app } = await modApp();
    const manifest = manifestFor(TODAY);
    await importJson(app, manifest);
    const reply = await approve(app, TODAY, manifest.contentHash);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.status, 'approved');
    assert.equal(await p.redis.hGet(Keys.queue(), TODAY), manifest.contentHash);
    const stored = await readContent(p, manifest.contentHash);
    assert.equal(stored?.state, 'APPROVED');
    assert.equal(stored?.approvedBy, MOD_ID);
    assert.equal((await approve(app, TODAY, manifest.contentHash)).body.status, 'already-approved');
    const published = await ensureDailyPublished(p, { dayKey: TODAY, actor: CRON });
    assert.equal(published.status, 'published');
    assert.deepEqual(p.reddit.posts[0]?.postData?.contentHash, manifest.contentHash);
  });

  it('an edited manifest has a new hash: the approval does not carry over until it is approved and replaces the old one', async () => {
    const { p, app } = await modApp();
    const original = manifestFor(TOMORROW);
    await importJson(app, original);
    await approve(app, TOMORROW, original.contentHash);
    const { contentHash: _h, ...body } = original;
    const edited = withContentHash({ ...body, description: 'Edited after approval: a new hash.' });
    const imported = await importJson(app, edited);
    assert.equal(imported.body.state, 'VALIDATED');
    assert.notEqual(edited.contentHash, original.contentHash);
    assert.equal(await p.redis.hGet(Keys.queue(), TOMORROW), original.contentHash);

    const replaced = await approve(app, TOMORROW, edited.contentHash);
    assert.equal(replaced.body.status, 'replaced');
    assert.equal(replaced.body.replaced, original.contentHash);
    assert.equal(await p.redis.hGet(Keys.queue(), TOMORROW), edited.contentHash);
    assert.equal((await readContent(p, original.contentHash))?.state, 'VALIDATED');
    assert.equal((await readContent(p, original.contentHash))?.approvedBy, null);
    assert.equal((await audits(p)).at(-1)?.action, 'content.replace');
  });

  it('refuses drafts, other days, unknown hashes and a launch-day mismatch', async () => {
    const { p, app } = await modApp();
    const tomorrow = manifestFor(TOMORROW);
    await importJson(app, tomorrow);
    assert.equal((await approve(app, addDays(TODAY, 2), tomorrow.contentHash)).body.code, 'INPUT_INVALID');
    assert.equal((await approve(app, TOMORROW, 'a'.repeat(64))).body.code, 'NOT_FOUND');
    assert.equal((await approve(app, addDays(TODAY, -1), tomorrow.contentHash)).body.code, 'INPUT_INVALID');

    const draft: ContentRecord = {
      contentHash: tomorrow.contentHash,
      state: 'DRAFT',
      manifest: tomorrow,
      report: { contentHash: tomorrow.contentHash, ok: false, issues: [], routes: [], generatedAt: '2026-12-04T00:00:00.000Z' },
      importedBy: MOD_ID,
      importedAt: 1,
      approvedBy: null,
      approvedAt: null,
    };
    await p.redis.set(Keys.content(tomorrow.contentHash), JSON.stringify(draft));
    assert.match((await approve(app, TOMORROW, tomorrow.contentHash)).body.message, /passed/);

    const renumbered = manifestFor(addDays(TODAY, 3), { dailyNumber: 40 });
    await importJson(app, renumbered);
    assert.match((await approve(app, addDays(TODAY, 3), renumbered.contentHash)).body.message, /daily number/);
    assert.equal(await p.redis.hGet(Keys.queue(), TOMORROW), undefined);
  });

  it('a frozen or published day can never be edited', async () => {
    const { p, app } = await modApp([TODAY]);
    await ensureDailyPublished(p, { dayKey: TODAY, actor: CRON });
    const { contentHash: _h, ...body } = manifestFor(TODAY);
    const replacement = withContentHash({ ...body, title: 'Swapped after publishing' });
    await importJson(app, replacement);
    const reply = await approve(app, TODAY, replacement.contentHash);
    assert.equal(reply.status, 409);
    assert.match(reply.body.message, /frozen/);
    assert.equal(await p.redis.hGet(Keys.queue(), TODAY), manifestFor(TODAY).contentHash);
    // Re-importing the frozen content never downgrades it.
    const again = await importJson(app, manifestFor(TODAY));
    assert.equal(again.body.state, 'FROZEN');
    assert.equal((await readContent(p, manifestFor(TODAY).contentHash))?.state, 'FROZEN');
  });

  it('a day with a publication in progress cannot be re-approved', async () => {
    const { p, app } = await modApp([TOMORROW]);
    const record = {
      dayKey: TOMORROW,
      challengeId: 'bb-x',
      contentHash: manifestFor(TOMORROW).contentHash,
      state: 'RECONCILE_REQUIRED',
      attemptId: 'a',
      owner: null,
      leaseExpiresAt: null,
      lastTransitionAt: 1,
      postId: null,
      duplicates: [],
      reconcileAttempts: 0,
      error: null,
    };
    await p.redis.set(Keys.publish(TOMORROW), JSON.stringify(record));
    const { contentHash: _h, ...body } = manifestFor(TOMORROW);
    const other = withContentHash({ ...body, title: 'Other' });
    await importJson(app, other);
    assert.match((await approve(app, TOMORROW, other.contentHash)).body.message, /being published/);
  });

  it('shows a stored content record with its manifest and report', async () => {
    const { app } = await modApp();
    const manifest = manifestFor(TOMORROW);
    await importJson(app, manifest);
    const view = await call<ContentView>(app, 'GET', `/api/mod/content/${manifest.contentHash}`);
    assert.equal(view.status, 200);
    assert.deepEqual(view.body.manifest, manifest);
    assert.equal(view.body.report?.ok, true);
    assert.equal((await call<ApiError>(app, 'GET', '/api/mod/content/nothex')).body.code, 'INPUT_INVALID');
    assert.equal((await call<ApiError>(app, 'GET', `/api/mod/content/${'b'.repeat(64)}`)).body.code, 'NOT_FOUND');
  });
});

describe('A70 bundled reviewed drafts', () => {
  const dir = new URL('../../content/dailies/', import.meta.url);
  const drafts = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as DailyManifest);

  it('imports all seven reviewed drafts as VALIDATED and approves none', async () => {
    assert.equal(drafts.length, 7);
    const p = await setup(at('2026-12-04', 12), [], { launchDay: '2026-12-05' });
    p.as({ userId: MOD_ID });
    const app = createModRoutes(p, { bundledDrafts: async () => drafts });
    const reply = await call<ModBundledImportResponse>(app, 'POST', '/api/mod/challenges/import-bundled', {});
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.results.map((r) => r.state), Array(7).fill('VALIDATED'));
    assert.deepEqual(reply.body.results.map((r) => r.contentHash), drafts.map((d) => d.contentHash));
    assert.deepEqual(await p.redis.hGetAll(Keys.queue()), {});
    // Each exact hash still needs its own approval.
    const first = drafts[0];
    assert.ok(first);
    assert.equal((await approve(app, first.dayKey, first.contentHash)).body.status, 'approved');
  });

  it('the production routes offer the generated bundle by default', async () => {
    const p = await setup(at('2026-12-04', 12), [], { launchDay: '2026-12-05' });
    p.as({ userId: MOD_ID });
    const app = createApp(p);
    assert.equal((await call<ModStatus>(app, 'GET', '/api/mod/status')).body.bundled, 7);
    const reply = await call<ModBundledImportResponse>(app, 'POST', '/api/mod/challenges/import-bundled', {});
    assert.deepEqual(reply.body.results.map((r) => r.contentHash), drafts.map((d) => d.contentHash));
  });

  it('without bundled drafts the action explains that content must be pasted', async () => {
    const { p } = await modApp();
    const app = createModRoutes(p, { bundledDrafts: async () => [] });
    const reply = await call<ApiError>(app, 'POST', '/api/mod/challenges/import-bundled', {});
    assert.equal(reply.status, 404);
    assert.match(reply.body.message, /Paste them instead/);
  });
});

describe('A70 content index (C4)', () => {
  it('lists recent imports from the content index, not the audit trail', async () => {
    const { p, app } = await modApp();
    const manifest = manifestFor(TOMORROW);
    await importJson(app, manifest);
    await p.redis.del(Keys.auditIndex());
    const status = await call<ModStatus>(app, 'GET', '/api/mod/status');
    assert.deepEqual(status.body.imports.map((i) => i.contentHash), [manifest.contentHash]);
    assert.deepEqual(status.body.week[1]?.candidates.map((c) => c.contentHash), [manifest.contentHash]);
  });

  it('cleanup prunes index entries after the content retention and never deletes the index itself', async () => {
    const { p, app } = await modApp();
    const manifest = manifestFor(TOMORROW);
    await importJson(app, manifest);
    await p.redis.zAdd(Keys.expiryIndex(), { member: Keys.contentIndex(), score: 1 });
    p.clock.set(NOON + Retention.contentMs - 1);
    await runCleanup(p);
    assert.equal(await p.redis.zScore(Keys.contentIndex(), manifest.contentHash), NOON);
    p.clock.set(NOON + Retention.contentMs);
    await runCleanup(p);
    assert.equal(await p.redis.zScore(Keys.contentIndex(), manifest.contentHash), undefined);
  });
});
