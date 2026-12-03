import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiError, ArchiveChallengeResponse, RunStartResponse } from '../../src/shared/contracts/api.ts';
import { Keys, Retention, type PublicationRecord } from '../../src/shared/contracts/storage.ts';
import { addDays, dayWindow, isoOf } from '../../src/shared/contracts/time.ts';
import { ARCHIVE_DAYS } from '../../src/server/services/archive.ts';
import { UNAVAILABLE_MESSAGES } from '../../src/server/services/session.ts';
import {
  TODAY,
  YESTERDAY,
  call,
  manifestFor,
  playRun,
  seedDay,
  visit,
  world,
  type Seeded,
  type World,
} from './ranking-support.ts';

const detail = (w: World, day: string) => call<ArchiveChallengeResponse & ApiError>(w.app, 'GET', `/api/archive/${day}`);

const publish = async (w: World, seeded: Seeded): Promise<void> => {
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
  };
  await w.p.redis.set(Keys.publish(seeded.manifest.dayKey), JSON.stringify(record));
};

describe('GET /api/archive/:dayKey', () => {
  it("returns an archived day's own frozen manifest, canonical post and competition", async () => {
    const w = await world();
    const yesterday = await seedDay(w.p, YESTERDAY);
    await publish(w, yesterday);
    visit(w.p, yesterday, 't2_alice');
    const res = await detail(w, YESTERDAY);
    assert.equal(res.status, 200);
    const win = dayWindow(YESTERDAY);
    assert.deepEqual(res.body, {
      dayKey: YESTERDAY,
      challengeId: `bb-${YESTERDAY}`,
      postId: yesterday.postId,
      manifest: yesterday.manifest,
      competition: {
        state: 'FINAL',
        dayKey: YESTERDAY,
        dailyNumber: 6,
        opensAt: isoOf(win.opensAt),
        closesAt: isoOf(win.closesAt),
        finalizesAt: isoOf(win.finalizesAt),
        participants: 0,
        voidReason: null,
        lateStart: false,
      },
    } satisfies ArchiveChallengeResponse);
  });

  it("serves today's open day too, with live participants and no post when none is published", async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');
    await playRun(w, 'capacity');
    const res = await detail(w, TODAY);
    assert.deepEqual(
      [res.status, res.body.postId, res.body.competition.state, res.body.competition.participants],
      [200, null, 'OPEN', 1]
    );
    assert.deepEqual(res.body.manifest, w.today.manifest);
  });

  it('allows anonymous callers, with or without a post', async () => {
    const w = await world();
    await seedDay(w.p, YESTERDAY);
    visit(w.p, w.today);
    assert.equal((await detail(w, YESTERDAY)).status, 200);
    w.p.as({ postId: undefined, postData: undefined, userId: undefined });
    assert.equal((await detail(w, YESTERDAY)).body.challengeId, `bb-${YESTERDAY}`);
  });

  it('is NOT_FOUND outside the archive window: future, unfrozen, malformed, expired or beyond the newest 30', async () => {
    const w = await world();
    await seedDay(w.p, addDays(TODAY, 1));
    for (let i = 1; i <= ARCHIVE_DAYS + 2; i += 1) {
      if (i !== 3) await w.p.redis.hSet(Keys.dayChallenge(), { [addDays(TODAY, -i)]: `bb-${addDays(TODAY, -i)}` });
    }
    for (const day of [addDays(TODAY, 1), addDays(TODAY, -3), '2026-13-01', 'yesterday', '..%2Fsettings', addDays(TODAY, -(ARCHIVE_DAYS + 1))]) {
      const res = await detail(w, day);
      assert.deepEqual([res.status, res.body.code], [404, 'NOT_FOUND'], day);
    }
    const late = await world(dayWindow(TODAY).closesAt + Retention.challengeAfterCloseMs + 1);
    await late.p.redis.hSet(Keys.dayChallenge(), { [TODAY]: `bb-${TODAY}` });
    await late.p.redis.set(Keys.challenge(`bb-${TODAY}`), JSON.stringify({ manifest: manifestFor(TODAY), frozenAt: 1, voided: null }));
    assert.equal((await detail(late, TODAY)).body.code, 'NOT_FOUND', 'past challenge retention');
  });

  it('refuses voided, missing, invalid and unsupported-rules days with honest reasons and no substitute (D08)', async () => {
    const w = await world();
    for (const offset of [-1, -2, -3, -4]) await seedDay(w.p, addDays(TODAY, offset));
    const voided = manifestFor(addDays(TODAY, -1));
    await w.p.redis.set(
      Keys.challenge(voided.challengeId),
      JSON.stringify({ manifest: voided, frozenAt: 1, voided: { reason: 'defect', by: 't2_mod', at: 2 } })
    );
    await w.p.redis.del(Keys.challenge(`bb-${addDays(TODAY, -2)}`));
    const tampered = manifestFor(addDays(TODAY, -3));
    await w.p.redis.set(Keys.challenge(tampered.challengeId), JSON.stringify({ manifest: { ...tampered, title: 'Edited' }, frozenAt: 1, voided: null }));
    const retired = manifestFor(addDays(TODAY, -4));
    await w.p.redis.set(
      Keys.challenge(retired.challengeId),
      JSON.stringify({ manifest: { ...retired, rulesVersion: 'bb-rules-0' }, frozenAt: 1, voided: null })
    );
    const expected: [number, string][] = [
      [-1, UNAVAILABLE_MESSAGES.VOIDED],
      [-2, UNAVAILABLE_MESSAGES.MANIFEST_MISSING],
      [-3, UNAVAILABLE_MESSAGES.MANIFEST_INVALID],
      [-4, UNAVAILABLE_MESSAGES.RULES_UNSUPPORTED],
    ];
    for (const [offset, message] of expected) {
      const res = await detail(w, addDays(TODAY, offset));
      assert.deepEqual([res.status, res.body.code, res.body.message], [404, 'CHALLENGE_UNAVAILABLE', message], String(offset));
      assert.equal(res.body.manifest, undefined, 'no content is substituted');
    }
  });

  it('is read-only practice: it issues no run and ranked starts still follow the trusted post', async () => {
    const w = await world();
    const yesterday = await seedDay(w.p, YESTERDAY);
    visit(w.p, w.today, 't2_alice');
    assert.equal((await detail(w, YESTERDAY)).status, 200);
    assert.deepEqual(w.p.redis.controls.keys(Keys.run('')), []);
    assert.equal(await w.p.redis.get(Keys.active('t2_alice')), undefined);
    const start = await call<RunStartResponse>(w.app, 'POST', '/api/runs/start', {});
    assert.deepEqual([start.status, start.body.challengeId], [200, `bb-${TODAY}`]);
    visit(w.p, yesterday, 't2_bob');
    assert.equal((await detail(w, YESTERDAY)).status, 200);
    assert.equal((await call<ApiError>(w.app, 'POST', '/api/runs/start', {})).body.code, 'DAILY_CLOSED');
  });
});
