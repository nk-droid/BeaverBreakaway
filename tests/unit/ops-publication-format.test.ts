import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { describePublication, publicationOk } from '../../src/server/jobs/health.ts';
import { toastFor } from '../../src/server/jobs/routes.ts';
import {
  byCreation,
  chooseCanonical,
  dailyPostText,
  dailyPostTitle,
  formatDailyNumber,
  isUncertain,
  leaseLive,
  matchesPublication,
  type PublishResult,
  type PublishStatus,
} from '../../src/server/services/publication.ts';
import { postDataFor, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import type { AppPost } from '../../src/shared/contracts/platform.ts';
import type { PublicationRecord } from '../../src/shared/contracts/storage.ts';

const manifest = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

const post = (postId: string, createdAtMs: number, extra: Partial<AppPost> = {}): AppPost => ({
  postId,
  createdAtMs,
  title: 't',
  postData: postDataFor(manifest),
  removed: false,
  ...extra,
});

const record = (state: PublicationRecord['state'], leaseExpiresAt: number | null): PublicationRecord => ({
  dayKey: manifest.dayKey,
  challengeId: manifest.challengeId,
  contentHash: manifest.contentHash,
  state,
  attemptId: 'a',
  owner: 'o',
  leaseExpiresAt,
  lastTransitionAt: 0,
  postId: null,
  duplicates: [],
  reconcileAttempts: 0,
  error: null,
});

describe('A50 post content', () => {
  it('titles the post from approved content with a zero-padded daily number', () => {
    assert.equal(dailyPostTitle(manifest), 'Beaver Breakaway — Daily #001: The Shortcut');
    assert.equal(dailyPostTitle({ ...manifest, dailyNumber: 24, title: 'Fork in the River' }), 'Beaver Breakaway — Daily #024: Fork in the River');
    assert.equal(formatDailyNumber(1234), '1234');
  });

  it('the text fallback names the game, the challenge and how to open it, and nothing secret', () => {
    const text = dailyPostText(manifest);
    assert.ok(text.startsWith(`${dailyPostTitle(manifest)}\n\n${manifest.description}\n`));
    assert.match(text, /interactive daily game post/);
    assert.match(text, /Reddit app or on reddit\.com/);
    assert.equal(text.includes(manifest.contentHash), false);
    assert.ok(text.length < 1000);
  });
});

describe('A50 canonical choice', () => {
  it('matches on the challenge, hash and day in post data only', () => {
    const ref = { dayKey: manifest.dayKey, challengeId: manifest.challengeId, contentHash: manifest.contentHash };
    assert.equal(matchesPublication(post('t3_a', 1), ref), true);
    assert.equal(matchesPublication(post('t3_a', 1, { postData: null }), ref), false);
    assert.equal(matchesPublication(post('t3_a', 1), { ...ref, contentHash: 'f'.repeat(64) }), false);
    assert.equal(matchesPublication(post('t3_a', 1), { ...ref, challengeId: 'other' }), false);
  });

  it('picks the oldest live post, then the lowest post ID, independent of input order', () => {
    const posts = [post('t3_c', 5), post('t3_b', 3), post('t3_a', 3), post('t3_z', 1, { removed: true })];
    for (const order of [posts, [...posts].reverse(), [posts[2], posts[0], posts[3], posts[1]]]) {
      const { canonical, others } = chooseCanonical(order.filter((p): p is AppPost => p !== undefined));
      assert.equal(canonical?.postId, 't3_a');
      assert.deepEqual(others.map((p) => p.postId), ['t3_z', 't3_b', 't3_c']);
    }
    assert.equal(chooseCanonical([post('t3_x', 1, { removed: true })]).canonical, null);
    assert.ok(byCreation(post('t3_a', 1), post('t3_b', 1)) < 0);
  });
});

describe('A50 lease rules', () => {
  it('a lease is live strictly before its expiry instant', () => {
    assert.equal(leaseLive(record('CLAIMED', 100), 99), true);
    assert.equal(leaseLive(record('CLAIMED', 100), 100), false);
    assert.equal(leaseLive(record('CLAIMED', null), 0), false);
  });

  it('only RECONCILE_REQUIRED and an expired POSTING lease are uncertain', () => {
    assert.equal(isUncertain(record('RECONCILE_REQUIRED', null), 0), true);
    assert.equal(isUncertain(record('POSTING', 100), 100), true);
    assert.equal(isUncertain(record('POSTING', 100), 99), false);
    for (const state of ['READY', 'CLAIMED', 'PUBLISHED', 'REMOVED', 'FAILED'] as const) {
      assert.equal(isUncertain(record(state, 1), 1_000), false, state);
    }
    assert.equal(isUncertain(null, 0), false);
  });
});

describe('A50 operator text', () => {
  const statuses: PublishStatus[] = [
    'published', 'existing', 'adopted', 'disabled', 'no-content', 'invalid-content', 'not-today',
    'busy', 'reconcile-required', 'removed', 'failed', 'retryable', 'superseded', 'refused',
  ];
  const result = (status: PublishStatus): PublishResult => ({
    dayKey: '2026-12-04',
    status,
    state: 'PUBLISHED',
    postId: 't3_x',
    attemptId: 'attempt',
    detail: 'DETAIL',
    created: false,
    duplicates: ['t3_y'],
  });

  it('every status has a moderator toast and a health summary', () => {
    for (const status of statuses) {
      assert.ok(toastFor(result(status)).length > 10, status);
      assert.equal(
        describePublication(result(status)),
        `2026-12-04 ${status} state=PUBLISHED post=t3_x duplicates=1 (DETAIL)`
      );
    }
  });

  it('only settled outcomes count as healthy', () => {
    const healthy = statuses.filter((status) => publicationOk(result(status)));
    assert.deepEqual(healthy, ['published', 'existing', 'adopted', 'disabled', 'busy']);
  });
});
