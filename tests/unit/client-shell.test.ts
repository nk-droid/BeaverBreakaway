import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ApiRequestError } from '../../src/client/shell/api.ts';
import { ServerClock } from '../../src/client/shell/clock.ts';
import {
  describeAssetError,
  describeBootError,
  describeStartError,
  describeUnavailable,
  submissionOutcome } from '../../src/client/shell/errors.ts';
import { formatDay, formatDuration, guestRace, playLabel, rankedAvailability, shortName, statusChips, statusLine } from '../../src/client/shell/format.ts';
import { parseSettings } from '../../src/client/shell/settings.ts';
import { takeRoute, writeRoute } from '../../src/client/shell/storage.ts';
import { ERROR_STATUS, type BootstrapResponse, type ErrorCode } from '../../src/shared/contracts/api.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import type { CompetitionState } from '../../src/shared/contracts/time.ts';

const manifest = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

const boot = (overrides: {
  state?: CompetitionState;
  signedIn?: boolean;
  canonical?: boolean;
  ranked?: boolean;
  participants?: number;
  best?: number | null;
  challenge?: boolean;
}): BootstrapResponse => ({
  serverNow: '2026-12-04T10:00:00.000Z',
  nextDayAt: '2026-12-05T00:00:00.000Z',
  post: { postId: 't3_x', kind: 'daily', canonical: overrides.canonical ?? true,
  },
  challenge:
    overrides.challenge === false
      ? null
      : {
          manifest,
          competition: {
            state: overrides.state ?? 'OPEN',
            dayKey: '2026-12-04',
            dailyNumber: 1,
            opensAt: '2026-12-04T00:00:00.000Z',
            closesAt: '2026-12-05T00:00:00.000Z',
            finalizesAt: '2026-12-05T00:02:00.000Z',
            participants: overrides.participants ?? 3,
            voidReason: overrides.state === 'VOID' ? 'bad map' : null,
            lateStart: false,
          },
        },
  unavailable: overrides.challenge === false ? { reason: 'MANIFEST_MISSING', message: 'Map missing.' } : null,
  practiceAlternative: null,
  player: {
    signedIn: overrides.signedIn ?? true,
    isModerator: false,
    displayName: 'ann',
    best: overrides.best ?? null,
    rank: null,
    streak: null,
    activeRun: null,
  },
  features: { ranked: overrides.ranked ?? true, archive: false, share: true, moderator: false,
  },
});

const NOW = Date.parse('2026-12-04T10:00:00.000Z');

describe('shell formatting', () => {
  it('formats countdowns to the next day', () => {
    assert.equal(formatDuration(0), 'now');
    assert.equal(formatDuration(-5), 'now');
    assert.equal(formatDuration(400), '1s');
    assert.equal(formatDuration(45_000), '45s');
    assert.equal(formatDuration(65_000), '1m 05s');
    assert.equal(formatDuration(5 * 3_600_000 + 2 * 60_000 + 1), '5h 02m');
    assert.equal(formatDuration(Number.NaN), 'now');
  });

  it('names the UTC competition day', () => {
    assert.equal(formatDay('2026-12-04'), 'Fri 4 Dec');
    assert.equal(formatDay('not a day'), 'not a day');
  });

  it('labels ranked only when it is really available', () => {
    assert.deepEqual(rankedAvailability(boot({})), { ranked: true });
    assert.deepEqual(rankedAvailability(boot({ signedIn: false })), { ranked: false, reason: 'signed-out',
    });
    assert.deepEqual(rankedAvailability(boot({ state: 'GRACE' })), { ranked: false, reason: 'not-open',
    });
    assert.deepEqual(rankedAvailability(boot({ canonical: false })), { ranked: false, reason: 'not-canonical',
    });
    assert.deepEqual(rankedAvailability(boot({ ranked: false })), { ranked: false, reason: 'feature-off',
    });
    assert.deepEqual(rankedAvailability(boot({ challenge: false })), { ranked: false, reason: 'unavailable',
    });
  });

  it('offers a logged-out visitor a guest race only where a signed-in player could race ranked (D-046)', () => {
    assert.equal(guestRace(boot({ signedIn: false })), true);
    assert.equal(guestRace(boot({})), false, 'signed in: ranked, not a guest');
    for (const blocked of [{ state: 'GRACE' as const }, { canonical: false }, { ranked: false }, { challenge: false }]) {
      assert.equal(guestRace(boot({ signedIn: false, ...blocked })), false, JSON.stringify(blocked));
    }
  });

  it('describes every competition state without invented statistics', () => {
    const open = statusLine(boot({ participants: 1 }), NOW);
    assert.equal(open.mode, 'ranked');
    assert.match(open.detail, /^1 player today/);
    assert.match(statusLine(boot({ participants: 0 }), NOW).detail, /No one has banked yet/);
    const withBest = boot({ best: 18, participants: 9 });
    withBest.player.rank = 2;
    assert.equal(statusLine(withBest, NOW).detail, 'Your best: 18 logs · rank 2 of 9.', 'shared rank and count, never a percentile');
    const guest = statusLine(boot({ signedIn: false }), NOW);
    assert.equal(guest.mode, 'practice');
    assert.equal(statusLine(boot({ state: 'GRACE' }), NOW).tone, 'closing');
    assert.equal(statusLine(boot({ state: 'FINAL' }), NOW).mode, 'practice');
    assert.match(statusLine(boot({ state: 'VOID' }), NOW).detail, /bad map/);
    assert.match(statusLine(boot({ state: 'SCHEDULED' }), NOW).headline, /Not open yet/);
    assert.equal(statusLine(boot({ challenge: false }), NOW).detail, 'Map missing.');
    for (const state of ['OPEN', 'GRACE', 'FINAL', 'VOID', 'SCHEDULED'] as CompetitionState[]) {
      assert.doesNotMatch(statusLine(boot({ state }), NOW).detail, /%|percent|top /i);
    }
  });

  it('shows the same status as glance-sized chips, each with its sentence', () => {
    const open = statusChips(boot({ participants: 12 }), NOW);
    assert.deepEqual(
      open.map((c) => [c.icon, c.value, c.said]), [['users', '12', '12 players today']]
    );
    const withBest = boot({ best: 18, participants: 9 });
    withBest.player.rank = 2;
    withBest.player.streak = { current: 3, longest: 3 };
    assert.deepEqual(
      statusChips(withBest, NOW, { streak: true }).map((c) => [c.icon, c.value, c.said]),
      [
        ['star', '18', 'Your best: 18 logs'],
        ['medal', '2/9', 'Rank 2 of 9'],
        ['flame', '3', 'Streak: 3 days'],
      ],
      'rank with its participant count, never a percentile'
    );
    assert.deepEqual(
      statusChips(withBest, NOW).map((c) => c.icon), ['star', 'medal'], 'the streak only where asked'
    );
    assert.equal(statusChips(boot({ participants: 0 }), NOW)[0]!.said, 'No one has banked yet today');
    assert.equal(statusChips(boot({ canonical: false }), NOW).at(-1)!.value, 'Not today’s post');
    assert.match(statusChips(boot({ state: 'SCHEDULED' }), NOW)[0]!.value, /^Opens /);
    assert.equal(statusChips(boot({ state: 'GRACE' }), NOW)[0]!.value, 'Closing');
    assert.deepEqual(
      statusChips(boot({ state: 'FINAL', participants: 4 }), NOW).map((c) => c.value), ['Final', '4']
    );
    assert.match(statusChips(boot({ state: 'VOID' }), NOW)[0]!.said, /bad map/);
    assert.deepEqual(statusChips(boot({ challenge: false }), NOW), []);
    for (const state of ['OPEN', 'GRACE', 'FINAL', 'VOID', 'SCHEDULED'] as CompetitionState[]) {
      for (const c of statusChips(boot({ state }), NOW)) assert.doesNotMatch(`${c.value} ${c.said}`, /%|percent|top /i);
    }
  });

  it('shortens a name for a compact chip without losing who it is (D-044)', () => {
    assert.equal(shortName('Mossy Otter'), 'Mossy');
    assert.equal(shortName('Maple bot'), 'Maple');
    assert.equal(shortName('Juniper bot'), 'Juniper');
    assert.equal(shortName('ann'), 'ann');
    assert.equal(shortName('beaverq'), 'beaverq');
    assert.equal(shortName('beaver_queen_42'), 'beaver…');
    assert.equal(shortName('Extraordinary Otter'), 'Extrao…', 'a long first word is cut, not shown whole');
    assert.equal(shortName('🦫🦫🦫🦫🦫🦫🦫🦫'), '🦫🦫🦫🦫🦫🦫…', 'counts characters, not code units');
    assert.equal(shortName('  Deleted player  '), 'Deleted');
  });

  it('labels the play button by mode', () => {
    assert.equal(playLabel(null), 'Play');
    assert.equal(playLabel(boot({})), 'Play');
    assert.equal(playLabel(boot({ best: 9 })), 'Beat your best');
    assert.equal(playLabel(boot({ signedIn: false })), 'Play', 'a guest can race live (D-046)');
    assert.equal(playLabel(boot({ signedIn: false, state: 'FINAL' })), 'Practice');
    assert.equal(playLabel(boot({ state: 'FINAL' })), 'Practice');
  });
});

describe('server clock', () => {
  it('reads server time from a monotonic anchor and ignores wall-clock jumps', () => {
    let mono = 1_000;
    let wall = 5;
    const clock = new ServerClock(
      () => mono, () => wall
    );
    assert.equal(clock.synced, false);
    assert.equal(clock.now(), 5, 'falls back to the device clock');
    assert.equal(clock.sync('2026-12-04T10:00:00.000Z', 1_000, 1_200), true);
    mono = 1_100;
    assert.equal(clock.now(), NOW, 'midpoint of the round trip');
    wall = 999_999_999;
    mono = 61_100;
    assert.equal(clock.now(), NOW + 60_000);
    assert.equal(clock.localAt(NOW + 61_000), 62_100);
  });

  it('keeps the tighter of two recent syncs and rejects junk', () => {
    let mono = 0;
    const clock = new ServerClock(
      () => mono, () => 0
    );
    clock.sync('2026-12-04T10:00:00.000Z', 0, 100);
    mono = 1_000;
    clock.sync('2026-12-04T10:00:05.000Z', 1_000, 3_000);
    assert.equal(clock.uncertaintyMs, 50);
    assert.equal(clock.sync('yesterday', 0, 1), false);
    assert.equal(clock.sync('2026-12-04T10:00:00.000Z', 5, 1), false);
  });
});

describe('device settings and routes', () => {
  it('parses stored settings defensively', () => {
    assert.equal(parseSettings({ performance: true }).performance, true);
    assert.equal(parseSettings({ performance: 'true' }).performance, false);
    assert.deepEqual(parseSettings(null), { sound: true, reducedMotion: null, helpSeen: false, controls: 'auto',
      performance: false,
    });
    assert.deepEqual(
      parseSettings({
        sound: false, reducedMotion: true, helpSeen: true, controls: 'pad',
      }), {
      sound: false,
      reducedMotion: true,
      helpSeen: true,
      controls: 'pad',
    performance: false,
      }
    );
    assert.deepEqual(
      parseSettings({
        sound: 'no', reducedMotion: 'yes', helpSeen: 1, controls: 'mouse',
      }), {
      sound: true,
      reducedMotion: null,
      helpSeen: false,
      controls: 'auto',
    performance: false,
      }
    );
  });

  it('hands the feed card route to the expanded view once, briefly', () => {
    const data = new Map<string, string>();
    const fake = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { value: fake, configurable: true,
    });
    try {
      writeRoute('leaderboard', 1_000);
      assert.equal(takeRoute(2_000), 'leaderboard');
      assert.equal(takeRoute(2_000), 'launch', 'consumed');
      writeRoute('leaderboard', 1_000);
      assert.equal(takeRoute(40_000), 'launch', 'expired');
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe('error states', () => {
  const apiError = (code: ErrorCode, retryable: boolean): ApiRequestError =>
    new ApiRequestError('api', `${code}!`, ERROR_STATUS[code], { code, message: `${code}!`, retryable,
    });

  it('gives boot, unavailable, asset and start failures distinct kinds', () => {
    assert.equal(describeBootError(new ApiRequestError('network', 'x')).kind, 'bootstrap');
    assert.equal(describeBootError(apiError('CHALLENGE_UNAVAILABLE', false)).kind, 'unavailable');
    assert.equal(describeUnavailable(boot({ challenge: false })).kind, 'unavailable');
    assert.equal(describeAssetError().kind, 'assets');
    const auth = describeStartError(apiError('AUTH_REQUIRED', false));
    assert.deepEqual([auth.kind, auth.signIn, auth.practice, auth.retry], ['auth', true, true, false]);
    assert.equal(describeStartError(apiError('DAILY_CLOSED', false)).kind, 'closed');
    assert.equal(describeStartError(apiError('RATE_LIMITED', true)).kind, 'busy');
    assert.equal(describeStartError(apiError('RUN_ACTIVE', false)).kind, 'session');
    assert.equal(describeStartError(new ApiRequestError('timeout', 'slow')).practice, true);
    const kinds = new Set(
      [describeBootError(new Error('x')), describeUnavailable(boot({ challenge: false })), describeAssetError(), describeStartError(apiError('AUTH_REQUIRED', false))].map(
        (e) => e.kind
      )
    );
    assert.equal(kinds.size, 4);
  });

  it('keeps retrying a submission only while it can still be ranked', () => {
    const deadline = 10_000;
    assert.deepEqual(submissionOutcome(new ApiRequestError('network', 'x'), 5_000, deadline), { kind: 'retry' });
    assert.deepEqual(submissionOutcome(apiError('VERIFICATION_BUSY', true), 5_000, deadline), { kind: 'retry' });
    assert.equal(submissionOutcome(new ApiRequestError('network', 'x'), 10_001, deadline).kind, 'unranked');
    const expired = submissionOutcome(apiError('RUN_EXPIRED', false), 5_000, deadline);
    assert.deepEqual(expired, { kind: 'unranked', reason: 'expired', message: 'RUN_EXPIRED!',
    });
    const rejected = submissionOutcome(apiError('INPUT_INVALID', false), 5_000, deadline);
    assert.equal(rejected.kind === 'unranked' && rejected.reason, 'rejected');
    const conflict = submissionOutcome(apiError('SUBMISSION_CONFLICT', false), 5_000, deadline);
    assert.equal(conflict.kind === 'unranked' && conflict.reason, 'rejected');
  });
});
