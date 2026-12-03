import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keys, PROFILE_DAYS_KEPT } from '../../src/shared/contracts/storage.ts';
import { addDays } from '../../src/shared/contracts/time.ts';
import { createTestPlatform } from '../../src/server/platform/fakes.ts';
import { deriveStreak, readStreak } from '../../src/server/services/streaks.ts';
import { newProfile, withParticipationDay } from '../../src/server/storage/profile.ts';

const TODAY = '2026-12-10';
const d = (offset: number): string => addDays(TODAY, offset);

describe('deriveStreak', () => {
  it('counts consecutive days ending today', () => {
    assert.deepEqual(deriveStreak([d(-2), d(-1), d(0)], 0, TODAY), { current: 3, longest: 3 });
  });

  it('keeps a streak ending yesterday alive while today is open', () => {
    assert.deepEqual(deriveStreak([d(-3), d(-2), d(-1)], 0, TODAY), { current: 3, longest: 3 });
  });

  it('breaks the current streak after a whole missed day, keeping the longest', () => {
    assert.deepEqual(deriveStreak([d(-5), d(-4), d(-3), d(-2)], 0, TODAY), { current: 0, longest: 4 });
    assert.deepEqual(deriveStreak([d(-6), d(-5), d(-4), d(-1), d(0)], 0, TODAY), { current: 2, longest: 3 });
  });

  it('ignores duplicates, malformed entries and days after today', () => {
    assert.deepEqual(deriveStreak([d(-1), d(-1), d(0), d(0), 'nope', d(1), d(2)], 0, TODAY), { current: 2, longest: 2 });
    assert.deepEqual(deriveStreak([], 0, TODAY), { current: 0, longest: 0 });
  });

  it('crosses month and year ends', () => {
    assert.deepEqual(deriveStreak(['2026-12-30', '2026-12-31', '2027-01-01'], 0, '2027-01-01'), { current: 3, longest: 3 });
  });

  it('uses the stored longest streak when its days are no longer kept', () => {
    assert.deepEqual(deriveStreak([d(-1), d(0)], 45, TODAY), { current: 2, longest: 45 });
  });
});

describe('participation days feeding the streak', () => {
  it('lets a late old-day completion join two runs without breaking or double-counting the newer day', () => {
    let profile = newProfile('t2_alice', 0);
    for (const day of [d(-3), d(-2), d(0)]) profile = withParticipationDay(profile, day, 1).profile;
    assert.deepEqual(deriveStreak(profile.days, profile.longestStreak, TODAY), { current: 1, longest: 2 });
    // Yesterday's run lands late, after today's.
    profile = withParticipationDay(profile, d(-1), 2).profile;
    assert.deepEqual(deriveStreak(profile.days, profile.longestStreak, TODAY), { current: 4, longest: 4 });
    // Repeats add nothing.
    const again = withParticipationDay(profile, d(-1), 3);
    assert.equal(again.added, false);
    assert.deepEqual(deriveStreak(again.profile.days, again.profile.longestStreak, TODAY), { current: 4, longest: 4 });
  });

  it('reports a streak longer than the kept window at the window length (the documented precision limit)', () => {
    let profile = newProfile('t2_alice', 0);
    const length = PROFILE_DAYS_KEPT + 15;
    // Days arrive oldest first, as they are played; only the newest 60 are kept.
    for (let i = length - 1; i >= 0; i -= 1) profile = withParticipationDay(profile, d(-i), 1).profile;
    const view = deriveStreak(profile.days, profile.longestStreak, TODAY);
    assert.equal(profile.days.length, PROFILE_DAYS_KEPT);
    assert.equal(view.current, PROFILE_DAYS_KEPT);
    assert.ok(view.longest >= PROFILE_DAYS_KEPT && view.longest <= PROFILE_DAYS_KEPT + 1);
  });
});

describe('readStreak', () => {
  it('reads the stored profile and reports zero for a newcomer', async () => {
    const p = createTestPlatform(0);
    assert.deepEqual(await readStreak(p, 't2_new', TODAY), { current: 0, longest: 0 });
    const profile = { ...newProfile('t2_alice', 1), days: [d(-2), d(-1)], longestStreak: 7 };
    await p.redis.set(Keys.profile('t2_alice'), JSON.stringify(profile));
    assert.deepEqual(await readStreak(p, 't2_alice', TODAY), { current: 2, longest: 7 });
    assert.deepEqual(await readStreak(p, 't2_alice', d(2)), { current: 0, longest: 7 });
  });
});
