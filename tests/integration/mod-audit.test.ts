import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestPlatform } from '../../src/server/platform/fakes.ts';
import { AUDIT_INDEX_MAX, AUDIT_TEXT_MAX, playerRef, readRecentAudit, recordAudit } from '../../src/server/services/audit.ts';
import { runCleanup } from '../../src/server/services/cleanup.ts';
import { Keys, Retention } from '../../src/shared/contracts/storage.ts';
import { at, LAUNCH } from './ops-helpers.ts';

const NOW = at(LAUNCH, 12);

describe('A70 audit trail', () => {
  it('records bounded text with a 90-day absolute expiry and an index entry', async () => {
    const p = createTestPlatform(NOW);
    const record = await recordAudit(p, {
      actor: 't2_mod',
      action: 'daily.void',
      dayKey: LAUNCH,
      reason: 'r'.repeat(500),
      detail: 'd'.repeat(500),
    });
    assert.equal(record.reason.length, AUDIT_TEXT_MAX);
    assert.equal(record.detail.length, AUDIT_TEXT_MAX);
    assert.equal(p.redis.controls.ttlOf(Keys.audit(record.id)), NOW + Retention.auditMs);
    assert.equal(await p.redis.zScore(Keys.auditIndex(), record.id), NOW);
    assert.equal(await p.redis.zScore(Keys.expiryIndex(), Keys.audit(record.id)), NOW + Retention.auditMs);
    assert.deepEqual(await readRecentAudit(p, 5), [record]);
  });

  it('keeps the index bounded by count and returns the newest first', async () => {
    const p = createTestPlatform(NOW);
    for (let i = 0; i < AUDIT_INDEX_MAX + 7; i += 1) {
      p.clock.advance(1);
      await recordAudit(p, { actor: 't2_mod', action: `a${i}`, dayKey: null, reason: 'r', detail: '' });
    }
    assert.equal(await p.redis.zCard(Keys.auditIndex()), AUDIT_INDEX_MAX);
    const recent = await readRecentAudit(p, 3);
    assert.deepEqual(recent.map((r) => r.action), [`a${AUDIT_INDEX_MAX + 6}`, `a${AUDIT_INDEX_MAX + 5}`, `a${AUDIT_INDEX_MAX + 4}`]);
  });

  it('expires records after 90 days and cleanup prunes their index entries', async () => {
    const p = createTestPlatform(NOW);
    await recordAudit(p, { actor: 't2_mod', action: 'settings.update', dayKey: null, reason: 'r', detail: '' });
    p.clock.set(NOW + Retention.auditMs);
    assert.deepEqual(await readRecentAudit(p, 5), []);
    await runCleanup(p);
    assert.equal(await p.redis.zCard(Keys.auditIndex()), 0);
  });

  it('refers to players by a stable one-way reference, never their ID', () => {
    const ref = playerRef(LAUNCH, 't2_player');
    assert.match(ref, /^p-[0-9a-f]{10}$/);
    assert.equal(ref, playerRef(LAUNCH, 't2_player'));
    assert.notEqual(ref, playerRef('2026-12-05', 't2_player'));
    assert.equal(ref.includes('player'), false);
  });
});
