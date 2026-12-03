import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { withContentHash, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { DAY_MS, PROCESSING_DEADLINE_MS, dayWindow, isoOf, type DayKey } from '../../src/shared/contracts/time.ts';
import { Keys, type ChallengeRecord, type RunRecord } from '../../src/shared/contracts/storage.ts';
import { createFakeClock, createMemoryLog } from '../../src/server/platform/fakes.ts';
import { createMemoryRedis } from '../../src/server/platform/memory.ts';
import {
  loadChallenge,
  readDayChallengeId,
  readDayIndex,
  readPost,
  readSettings,
} from '../../src/server/storage/challenges.ts';
import {
  activeExpiresAt,
  putActivePointer,
  putRun,
  readActiveRunId,
  readRun,
  runExpiresAt,
} from '../../src/server/storage/runs.ts';

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

/** The m0 fixture re-dated to `day` under a new challenge ID, re-hashed. */
const manifestFor = (day: DayKey): DailyManifest => {
  const { contentHash: _old, ...body } = FIXTURE;
  const win = dayWindow(day);
  return withContentHash({
    ...body,
    challengeId: `bb-${day}`,
    dayKey: day,
    opensAt: isoOf(win.opensAt),
    closesAt: isoOf(win.closesAt),
  });
};

const setup = () => {
  const clock = createFakeClock(dayWindow('2026-12-10').opensAt + 3_600_000);
  return { clock, redis: createMemoryRedis(clock.now), log: createMemoryLog() };
};

const storeChallenge = async (deps: ReturnType<typeof setup>, id: string, value: unknown): Promise<void> => {
  await deps.redis.set(Keys.challenge(id), typeof value === 'string' ? value : JSON.stringify(value));
};

describe('challenge repository', () => {
  it('loads a frozen challenge and revalidates its manifest', async () => {
    const deps = setup();
    const manifest = manifestFor('2026-12-10');
    const record: ChallengeRecord = { manifest, frozenAt: 5, voided: null };
    await storeChallenge(deps, manifest.challengeId, record);
    assert.deepEqual(await loadChallenge(deps, manifest.challengeId), { ok: true, record });
    assert.equal(deps.log.entries.length, 0);
  });

  it('reports a missing manifest as MANIFEST_MISSING without logging', async () => {
    const deps = setup();
    assert.deepEqual(await loadChallenge(deps, 'bb-none'), { ok: false, reason: 'MANIFEST_MISSING' });
    assert.equal(deps.log.entries.length, 0);
  });

  it('reports corrupt JSON, a bad envelope, a tampered manifest or a misfiled ID as MANIFEST_INVALID', async () => {
    const deps = setup();
    const manifest = manifestFor('2026-12-10');
    await storeChallenge(deps, 'bb-garbage', '{"manifest":');
    await storeChallenge(deps, 'bb-envelope', { manifest, frozenAt: 'yesterday', voided: null });
    await storeChallenge(deps, 'bb-tampered', { manifest: { ...manifest, title: 'Edited after freeze' }, frozenAt: 1, voided: null });
    await storeChallenge(deps, 'bb-misfiled', { manifest, frozenAt: 1, voided: null });
    for (const id of ['bb-garbage', 'bb-envelope', 'bb-misfiled']) {
      assert.deepEqual(await loadChallenge(deps, id), { ok: false, reason: 'MANIFEST_INVALID' }, id);
    }
    await storeChallenge(deps, manifest.challengeId, { manifest: { ...manifest, title: 'Edited after freeze' }, frozenAt: 1, voided: null });
    assert.deepEqual(await loadChallenge(deps, manifest.challengeId), { ok: false, reason: 'MANIFEST_INVALID' });
    assert.deepEqual(await loadChallenge(deps, 'bb-tampered'), { ok: false, reason: 'MANIFEST_INVALID' });
    assert.equal(deps.log.entries.length, 5);
    assert.ok(deps.log.entries.some((e) => e.error?.includes('contentHash')));
  });

  it('reports a manifest on an unsupported rules version as RULES_UNSUPPORTED', async () => {
    const deps = setup();
    const manifest = { ...manifestFor('2026-12-10'), rulesVersion: 'bb-rules-0' };
    await storeChallenge(deps, manifest.challengeId, { manifest, frozenAt: 1, voided: null });
    assert.deepEqual(await loadChallenge(deps, manifest.challengeId), { ok: false, reason: 'RULES_UNSUPPORTED' });
  });

  it('keeps the void flag', async () => {
    const deps = setup();
    const manifest = manifestFor('2026-12-10');
    const voided = { reason: 'bridge defect', by: 't2_mod', at: 9 };
    await storeChallenge(deps, manifest.challengeId, { manifest, frozenAt: 1, voided });
    const loaded = await loadChallenge(deps, manifest.challengeId);
    assert.ok(loaded.ok);
    assert.deepEqual(loaded.record.voided, voided);
  });
});

describe('post, settings and day index repositories', () => {
  it('reads a post record and rejects one filed under another post ID', async () => {
    const deps = setup();
    const manifest = manifestFor('2026-12-10');
    const record = {
      postId: 't3_a',
      dayKey: manifest.dayKey,
      challengeId: manifest.challengeId,
      contentHash: manifest.contentHash,
      rulesVersion: manifest.rulesVersion,
      canonical: true,
      removedAt: null,
    };
    await deps.redis.set(Keys.post('t3_a'), JSON.stringify(record));
    await deps.redis.set(Keys.post('t3_b'), JSON.stringify(record));
    assert.deepEqual(await readPost(deps, 't3_a'), record);
    assert.equal(await readPost(deps, 't3_b'), null);
    assert.equal(await readPost(deps, 't3_missing'), null);
    assert.equal(deps.log.entries.length, 1);
  });

  it('reads settings and treats a corrupt record as missing', async () => {
    const deps = setup();
    assert.equal(await readSettings(deps), null);
    const settings = { schemaVersion: 1, publishingEnabled: true, launchDay: '2026-12-04', initializedAt: 1 };
    await deps.redis.set(Keys.settings(), JSON.stringify(settings));
    assert.deepEqual(await readSettings(deps), settings);
    await deps.redis.set(Keys.settings(), JSON.stringify({ ...settings, launchDay: 'soon' }));
    assert.equal(await readSettings(deps), null);
  });

  it('lists the day index newest first and skips malformed entries', async () => {
    const deps = setup();
    await deps.redis.hSet(Keys.dayChallenge(), {
      '2026-12-08': 'bb-2026-12-08',
      '2026-12-10': 'bb-2026-12-10',
      '2026-12-09': 'bb-2026-12-09',
      'not-a-day': 'bb-x',
      '2026-12-11': 'Bad ID!',
    });
    assert.deepEqual(
      (await readDayIndex(deps)).map((e) => e.dayKey),
      ['2026-12-10', '2026-12-09', '2026-12-08']
    );
    assert.equal(deps.log.entries.length, 2);
    assert.equal(await readDayChallengeId(deps, '2026-12-09'), 'bb-2026-12-09');
    assert.equal(await readDayChallengeId(deps, '2026-12-11'), null);
    assert.equal(await readDayChallengeId(deps, '2026-12-12'), null);
  });
});

describe('run repository', () => {
  const run = (overrides: Partial<RunRecord> = {}): RunRecord => {
    const issuedAt = dayWindow('2026-12-10').opensAt + 3_600_000;
    return {
      runId: 'run00000000000000000007',
      userId: 't2_alice',
      postId: 't3_a',
      dayKey: '2026-12-10',
      challengeId: 'bb-2026-12-10',
      contentHash: 'b'.repeat(64),
      rulesVersion: 'bb-rules-1',
      issuedAt,
      startAt: issuedAt + 3_000,
      finishAt: issuedAt + 63_000,
      submitBy: issuedAt + 78_000,
      state: 'ISSUED',
      firstReceivedAt: null,
      inputHash: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      receipt: null,
      error: null,
      ...overrides,
    };
  };

  it('writes a run with absolute expiry finishAt + 24 h, indexed for cleanup', async () => {
    const deps = setup();
    const record = run();
    await putRun(deps.redis, record);
    assert.deepEqual(await readRun(deps, record.runId), record);
    assert.equal(runExpiresAt(record), record.finishAt + DAY_MS);
    assert.equal(deps.redis.controls.ttlOf(Keys.run(record.runId)), record.finishAt + DAY_MS);
    assert.equal(await deps.redis.zScore(Keys.expiryIndex(), Keys.run(record.runId)), record.finishAt + DAY_MS);
  });

  it('points the user at the run until submitBy + processing deadline, without indexing the reused key', async () => {
    const deps = setup();
    const record = run();
    await putActivePointer(deps.redis, record);
    assert.equal(await readActiveRunId(deps, 't2_alice'), record.runId);
    assert.equal(activeExpiresAt(record), record.submitBy + PROCESSING_DEADLINE_MS);
    assert.equal(deps.redis.controls.ttlOf(Keys.active('t2_alice')), record.submitBy + PROCESSING_DEADLINE_MS);
    assert.equal(await deps.redis.zScore(Keys.expiryIndex(), Keys.active('t2_alice')), undefined);
    deps.clock.set(record.submitBy + PROCESSING_DEADLINE_MS);
    assert.equal(await readActiveRunId(deps, 't2_alice'), null);
  });

  it('treats malformed IDs, corrupt pointers and misfiled runs as missing', async () => {
    const deps = setup();
    assert.equal(await readRun(deps, '../../etc'), null);
    await deps.redis.set(Keys.active('t2_alice'), 'not a run id!');
    assert.equal(await readActiveRunId(deps, 't2_alice'), null);
    await deps.redis.set(Keys.run('run00000000000000000008'), JSON.stringify(run()));
    assert.equal(await readRun(deps, 'run00000000000000000008'), null);
    await deps.redis.set(Keys.run('run00000000000000000009'), JSON.stringify({ ...run(), state: 'LOST' }));
    assert.equal(await readRun(deps, 'run00000000000000000009'), null);
    assert.equal(deps.log.entries.length, 3);
  });
});
