import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TestPlatform } from '../../src/server/platform/fakes.ts';
import { runWatchdog } from '../../src/server/jobs/watchdog.ts';
import { competitionStatus } from '../../src/server/services/finalize.ts';
import { ensureDailyPublished } from '../../src/server/services/publication.ts';
import { Keys, QUEUE_WARNING_DEPTH, type ChallengeRecord, type HealthEntry } from '../../src/shared/contracts/storage.ts';
import { FINALIZE_AFTER_CLOSE_MS, addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { CRON, LAUNCH, at, countListings, manifestFor, queueContent, readPublication, setup } from './ops-helpers.ts';

const DAY = LAUNCH;
const NEXT = addDays(DAY, 1);

const health = async (p: TestPlatform): Promise<Record<string, HealthEntry>> =>
  Object.fromEntries(
    Object.entries(await p.redis.hGetAll(Keys.health())).map(([job, raw]) => [job, JSON.parse(raw) as HealthEntry])
  );

describe('A50 watchdog', () => {
  it('discovers a missed day after midnight and publishes it without waiting for the next cron', async () => {
    const p = await setup(at(NEXT, 0, 5), [DAY, NEXT]);
    const report = await runWatchdog(p);
    assert.equal(report.publication?.status, 'published');
    assert.equal(p.reddit.posts[0]?.postData?.dayKey, NEXT);
    // Yesterday is never created after its day closed.
    assert.equal(report.yesterday, null);
    assert.equal(await readPublication(p, DAY), null);
    const h = await health(p);
    assert.equal(h.publication?.ok, true);
    assert.match(h.publication?.detail ?? '', new RegExp(`^${NEXT} published`));
  });

  it('with publishing disabled it reconciles an uncertain day but never creates', async () => {
    const p = await setup(at(DAY, 12), [DAY], { publishingEnabled: false });
    const idle = await runWatchdog(p);
    assert.equal(idle.publication, null);
    assert.equal(p.reddit.createCalls, 0);
    assert.match((await health(p)).publication?.detail ?? '', /publishing disabled; nothing uncertain/);

    // A moderator's create-today had a lost response.
    p.reddit.behaviors.push('lost');
    await ensureDailyPublished(p, { dayKey: DAY, actor: { kind: 'moderator', userId: 't2_mod' } });
    p.clock.advance(5 * 60_000);
    const report = await runWatchdog(p);
    assert.equal(report.publication?.status, 'adopted');
    assert.equal(p.reddit.createCalls, 1);
  });

  it("reconciles yesterday's uncertain publication after midnight, read-only", async () => {
    const p = await setup(at(DAY, 23, 59), [DAY, NEXT]);
    p.reddit.behaviors.push('lost');
    p.reddit.hiddenNewest = 1;
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    p.clock.set(at(NEXT, 0, 5));
    p.reddit.hiddenNewest = 0;
    const report = await runWatchdog(p);
    // Today is published by the watchdog; yesterday's lost post is adopted, not recreated.
    assert.equal(report.publication?.status, 'published');
    assert.equal(report.yesterday?.status, 'adopted');
    assert.equal(report.yesterday?.postId, 't3_fake1');
    assert.equal(p.reddit.createCalls, 2);
  });

  it('leaves settled days alone: no listing scans once published', async () => {
    const p = await setup(at(DAY, 12), [DAY]);
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    const listings = countListings(p);
    for (let i = 0; i < 5; i += 1) {
      p.clock.advance(5 * 60_000);
      assert.equal((await runWatchdog(p)).publication?.status, 'existing');
    }
    assert.equal(listings(), 0);
    assert.equal(p.reddit.createCalls, 1);
  });

  it(`warns when fewer than ${QUEUE_WARNING_DEPTH} approved future days remain`, async () => {
    const p = await setup(at(DAY, 12), [DAY, addDays(DAY, 1), addDays(DAY, 2)]);
    // Unapproved and today's entries do not count.
    await queueContent(p, manifestFor(addDays(DAY, 3)), { state: 'VALIDATED' });
    let report = await runWatchdog(p);
    assert.equal(report.queueDepth, 2);
    assert.equal(report.queueWarning, true);
    let h = await health(p);
    assert.equal(h.queue?.ok, false);
    assert.match(h.queue?.detail ?? '', /2 approved future day\(s\); below 3/);

    await queueContent(p, manifestFor(addDays(DAY, 3)));
    report = await runWatchdog(p);
    assert.equal(report.queueDepth, 3);
    assert.equal(report.queueWarning, false);
    h = await health(p);
    assert.equal(h.queue?.ok, true);
  });
  it('auto-prepares and publishes today from bundled templates when the queue is empty', async () => {
    const p = await setup(at(DAY, 12), []);
    const report = await runWatchdog(p);
    assert.equal(report.publication?.status, 'published');
    assert.equal(p.reddit.createCalls, 1);
    assert.equal(p.reddit.posts[0]?.postData?.dayKey, DAY);
  });
});

describe('A50 finalization health', () => {
  it('derives GRACE, FINAL and VOID from time and the void flag without writing', async () => {
    const p = await setup(at(DAY, 12), [DAY]);
    await ensureDailyPublished(p, { dayKey: DAY, actor: CRON });
    // Pause publishing before advancing to NEXT so the watchdog reports NEXT as having no challenge.
    const existingSettings = JSON.parse((await p.redis.get(Keys.settings())) ?? '{}') as Record<string, unknown>;
    await p.redis.set(Keys.settings(), JSON.stringify({ ...existingSettings, publishingEnabled: false }));
    const challengeKey = Keys.challenge(`bb-${DAY}`);
    const before = await p.redis.get(challengeKey);
    const close = dayWindow(DAY).closesAt;

    p.clock.set(close + FINALIZE_AFTER_CLOSE_MS - 1);
    let rows = await competitionStatus(p, p.clock.now());
    assert.deepEqual(rows.map((r) => [r.dayKey, r.state]), [[DAY, 'GRACE'], [NEXT, 'OPEN']]);
    assert.equal(rows[1]?.challengeId, null);

    p.clock.set(close + FINALIZE_AFTER_CLOSE_MS);
    await runWatchdog(p);
    rows = await competitionStatus(p, p.clock.now());
    assert.equal(rows[0]?.state, 'FINAL');
    assert.equal((await health(p)).finalize?.detail, `${DAY}=FINAL ${NEXT}=OPEN(no challenge)`);

    // A late watchdog run changes nothing about the frozen challenge or its window.
    assert.equal(await p.redis.get(challengeKey), before);

    const record = JSON.parse(before ?? '{}') as ChallengeRecord;
    await p.redis.set(challengeKey, JSON.stringify({ ...record, voided: { reason: 'defect', by: 't2_mod', at: 1 } }));
    rows = await competitionStatus(p, p.clock.now());
    assert.equal(rows[0]?.state, 'VOID');
  });
});
