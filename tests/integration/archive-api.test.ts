import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArchiveEntry, ArchiveResponse, BootstrapResponse } from '../../src/shared/contracts/api.ts';
import { Keys, Retention, type PublicationRecord } from '../../src/shared/contracts/storage.ts';
import { DAY_MS, addDays, dayWindow } from '../../src/shared/contracts/time.ts';
import { ARCHIVE_DAYS } from '../../src/server/services/archive.ts';
import { excludePlayer } from '../../src/server/services/ranking.ts';
import { UNAVAILABLE_MESSAGES } from '../../src/server/services/session.ts';
import {
  TODAY,
  YESTERDAY,
  call,
  framesOf,
  manifestFor,
  playRun,
  seedDay,
  visit,
  world,
  type Seeded,
  type World,
} from './ranking-support.ts';

const archive = async (w: World): Promise<ArchiveResponse> => {
  const res = await call<ArchiveResponse>(w.app, 'GET', '/api/archive');
  assert.equal(res.status, 200);
  return res.body;
};

/** What A50 records once a day's post is published. */
const publish = async (w: World, seeded: Seeded, overrides: Partial<PublicationRecord> = {}): Promise<void> => {
  const record: PublicationRecord = {
    dayKey: seeded.manifest.dayKey,
    challengeId: seeded.manifest.challengeId,
    contentHash: seeded.manifest.contentHash,
    state: 'PUBLISHED',
    attemptId: 'attempt1',
    owner: null,
    leaseExpiresAt: null,
    lastTransitionAt: 1,
    postId: seeded.postId,
    duplicates: [],
    reconcileAttempts: 0,
    error: null,
    ...overrides,
  };
  await w.p.redis.set(Keys.publish(seeded.manifest.dayKey), JSON.stringify(record));
};

const byDay = (body: ArchiveResponse): Map<string, ArchiveEntry> => new Map(body.entries.map((e) => [e.dayKey, e]));

describe('GET /api/archive', () => {
  it('lists frozen days newest first with their own challenge, post and competition state', async () => {
    const w = await world();
    const yesterday = await seedDay(w.p, YESTERDAY);
    await publish(w, w.today);
    await publish(w, yesterday);
    await seedDay(w.p, addDays(TODAY, 1)); // frozen in advance: never revealed
    visit(w.p, w.today);
    const body = await archive(w);
    assert.deepEqual(body.entries, [
      {
        dayKey: TODAY,
        dailyNumber: 7,
        challengeId: `bb-${TODAY}`,
        title: `Day ${TODAY}`,
        description: w.today.manifest.description,
        postId: w.today.postId,
        competition: 'OPEN',
        playable: true,
        unavailableReason: null,
        myBest: null,
      },
      {
        dayKey: YESTERDAY,
        dailyNumber: 6,
        challengeId: `bb-${YESTERDAY}`,
        title: `Day ${YESTERDAY}`,
        description: yesterday.manifest.description,
        postId: yesterday.postId,
        competition: 'FINAL',
        playable: true,
        unavailableReason: null,
        myBest: null,
      },
    ] satisfies ArchiveEntry[]);
  });

  it("keeps an old post on its own challenge, practice only (D06)", async () => {
    const w = await world();
    const yesterday = await seedDay(w.p, YESTERDAY);
    await publish(w, yesterday);
    const entry = byDay(await archive(w)).get(YESTERDAY);
    assert.deepEqual([entry?.challengeId, entry?.postId, entry?.playable], [`bb-${YESTERDAY}`, yesterday.postId, true]);
    visit(w.p, yesterday, 't2_alice');
    const boot = await call<BootstrapResponse>(w.app, 'GET', '/api/bootstrap');
    assert.equal(boot.body.challenge?.manifest.challengeId, `bb-${YESTERDAY}`);
    assert.deepEqual([boot.body.challenge?.competition.state, boot.body.features.ranked], ['FINAL', false]);
  });

  it('shows an unsupported rules version honestly, with its retained metadata, never as playable (D08)', async () => {
    const w = await world();
    const old = manifestFor(YESTERDAY);
    await seedDay(w.p, YESTERDAY);
    await w.p.redis.set(
      Keys.challenge(old.challengeId),
      JSON.stringify({ manifest: { ...old, rulesVersion: 'bb-rules-0' }, frozenAt: 1, voided: null })
    );
    const entry = byDay(await archive(w)).get(YESTERDAY);
    assert.deepEqual(
      [entry?.playable, entry?.unavailableReason, entry?.title, entry?.dailyNumber],
      [false, UNAVAILABLE_MESSAGES.RULES_UNSUPPORTED, `Day ${YESTERDAY}`, 6]
    );
  });

  it('marks invalid, missing and voided challenges unplayable with honest reasons', async () => {
    const w = await world();
    for (const offset of [-1, -2, -3]) await seedDay(w.p, addDays(TODAY, offset));
    const tampered = manifestFor(addDays(TODAY, -1));
    await w.p.redis.set(
      Keys.challenge(tampered.challengeId),
      JSON.stringify({ manifest: { ...tampered, title: 'Edited after freeze' }, frozenAt: 1, voided: null })
    );
    await w.p.redis.del(Keys.challenge(`bb-${addDays(TODAY, -2)}`));
    await w.p.redis.set(Keys.settings(), JSON.stringify({ schemaVersion: 1, publishingEnabled: true, launchDay: '2026-12-04', initializedAt: 1 }));
    const voided = manifestFor(addDays(TODAY, -3));
    await w.p.redis.set(
      Keys.challenge(voided.challengeId),
      JSON.stringify({ manifest: voided, frozenAt: 1, voided: { reason: 'defect', by: 't2_mod', at: 2 } })
    );
    const entries = byDay(await archive(w));
    const invalid = entries.get(addDays(TODAY, -1));
    assert.deepEqual(
      [invalid?.playable, invalid?.unavailableReason, invalid?.title],
      [false, UNAVAILABLE_MESSAGES.MANIFEST_INVALID, 'Edited after freeze']
    );
    const missing = entries.get(addDays(TODAY, -2));
    assert.deepEqual(
      [missing?.playable, missing?.unavailableReason, missing?.title, missing?.dailyNumber, missing?.description],
      [false, UNAVAILABLE_MESSAGES.MANIFEST_MISSING, 'Daily #5', 5, '']
    );
    const voidedEntry = entries.get(addDays(TODAY, -3));
    assert.deepEqual(
      [voidedEntry?.playable, voidedEntry?.competition, voidedEntry?.unavailableReason],
      [false, 'VOID', UNAVAILABLE_MESSAGES.VOIDED]
    );
  });

  it('never invents an entry for a day without a frozen challenge (D07)', async () => {
    const w = await world();
    await seedDay(w.p, addDays(TODAY, -2));
    assert.deepEqual((await archive(w)).entries.map((e) => e.dayKey), [TODAY, addDays(TODAY, -2)]);
  });

  it("shows a signed-in caller's own ranked best, and nothing when logged out or excluded", async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    await playRun(w, 'capacity');
    visit(w.p, w.today, 't2_bob');
    await playRun(w, 'banking');
    visit(w.p, w.today, 't2_alice');
    assert.equal(byDay(await archive(w)).get(TODAY)?.myBest, 12);
    visit(w.p, w.today);
    assert.equal(byDay(await archive(w)).get(TODAY)?.myBest, null);
    await excludePlayer(w.p, TODAY, 't2_bob', 'review', 't2_mod');
    visit(w.p, w.today, 't2_bob');
    assert.equal(byDay(await archive(w)).get(TODAY)?.myBest, null);
  });

  it('never promotes an unverified score into ranked results (R14, server side)', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_guest');
    // A practice transcript played before signing in has no server-issued run.
    const practice = await call<{ code: string }>(
      w.app,
      'POST',
      '/api/runs/submit',
      JSON.stringify({ runId: 'local-practice-0001', contentHash: w.today.manifest.contentHash, rulesVersion: 'bb-rules-1', frames: framesOf('bridge') })
    );
    assert.deepEqual([practice.status, practice.body.code], [404, 'RUN_NOT_FOUND']);
    const claimed = await call<{ code: string }>(w.app, 'POST', '/api/runs/submit', JSON.stringify({ score: 15, dayKey: TODAY }));
    assert.equal(claimed.body.code, 'INPUT_INVALID');
    assert.equal(byDay(await archive(w)).get(TODAY)?.myBest, null);
    const boot = await call<BootstrapResponse>(w.app, 'GET', '/api/bootstrap');
    assert.deepEqual([boot.body.player.best, boot.body.player.streak], [null, { current: 0, longest: 0 }]);
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 0);
  });

  it('gives a post only when the publication is published and the post is canonical and live', async () => {
    const w = await world();
    const yesterday = await seedDay(w.p, YESTERDAY);
    const before = await seedDay(w.p, addDays(TODAY, -2));
    await publish(w, w.today, { state: 'RECONCILE_REQUIRED' });
    await publish(w, yesterday);
    await publish(w, before);
    await w.p.redis.set(
      Keys.post(before.postId),
      JSON.stringify({ ...JSON.parse((await w.p.redis.get(Keys.post(before.postId))) ?? '{}'), removedAt: 5 })
    );
    const entries = byDay(await archive(w));
    assert.deepEqual(
      [TODAY, YESTERDAY, addDays(TODAY, -2)].map((day) => entries.get(day)?.postId),
      [null, yesterday.postId, null]
    );
  });

  it('is bounded to the newest ARCHIVE_DAYS days within retention', async () => {
    const w = await world();
    for (let i = 1; i <= ARCHIVE_DAYS + 5; i += 1) await w.p.redis.hSet(Keys.dayChallenge(), { [addDays(TODAY, -i)]: `bb-${addDays(TODAY, -i)}` });
    const body = await archive(w);
    assert.equal(body.entries.length, ARCHIVE_DAYS);
    assert.equal(body.entries[0]?.dayKey, TODAY);
    assert.equal(body.entries.at(-1)?.dayKey, addDays(TODAY, -(ARCHIVE_DAYS - 1)));

    const late = await world(dayWindow(TODAY).closesAt + Retention.challengeAfterCloseMs + 1);
    await late.p.redis.hSet(Keys.dayChallenge(), { [TODAY]: `bb-${TODAY}` });
    const outside = await archive(late);
    assert.ok(!outside.entries.some((e) => e.dayKey === TODAY), 'a day past challenge retention is not listed');
    assert.ok(Retention.challengeAfterCloseMs > 30 * DAY_MS);
  });
});
