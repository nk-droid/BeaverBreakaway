import { readFileSync } from 'node:fs';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { parsePublication, type ModeratorActor } from '../../src/server/services/publication.ts';
import { readPost as readStoredPost } from '../../src/server/storage/index.ts';
import type { ContentState } from '../../src/shared/contracts/api.ts';
import { postDataFor, withContentHash, type DailyManifest, type ManifestBody } from '../../src/shared/contracts/manifest.ts';
import type { AppPost } from '../../src/shared/contracts/platform.ts';
import {
  Keys,
  type ChallengeRecord,
  type ContentRecord,
  type PostRecord,
  type PublicationRecord,
  type Settings,
} from '../../src/shared/contracts/storage.ts';
import { DAY_MS, dayStartMs, daysBetween, isoOf, type DayKey } from '../../src/shared/contracts/time.ts';

/** Shared fixtures for the A50 (ops) tests. Test-only; never imported by src. */

export const LAUNCH: DayKey = '2026-12-04';
export const MOD_ID = 't2_mod';
export const MOD: ModeratorActor = { kind: 'moderator', userId: MOD_ID };
export const CRON = { kind: 'cron' } as const;
export const WATCHDOG = { kind: 'watchdog' } as const;

const fixture = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

/** The committed fixture map re-dated to `dayKey`, numbered from LAUNCH, with a fresh hash. */
export const manifestFor = (dayKey: DayKey, overrides: Partial<ManifestBody> = {}): DailyManifest => {
  const { contentHash: _hash, ...body } = fixture;
  const start = dayStartMs(dayKey);
  return withContentHash({
    ...body,
    challengeId: `bb-${dayKey}`,
    dailyNumber: daysBetween(LAUNCH, dayKey) + 1,
    dayKey,
    opensAt: isoOf(start),
    closesAt: isoOf(start + DAY_MS),
    ...overrides,
  });
};

/** Instant within a UTC day. */
export const at = (dayKey: DayKey, h = 0, m = 0, s = 0, ms = 0): number =>
  dayStartMs(dayKey) + h * 3_600_000 + m * 60_000 + s * 1000 + ms;

export const writeSettings = async (p: TestPlatform, overrides: Partial<Settings> = {}): Promise<Settings> => {
  const settings: Settings = { schemaVersion: 1, publishingEnabled: true, launchDay: LAUNCH, initializedAt: 1, ...overrides };
  await p.redis.set(Keys.settings(), JSON.stringify(settings));
  return settings;
};

/** Stores content under its hash and points the day's queue entry at it. */
export const queueContent = async (
  p: TestPlatform,
  manifest: DailyManifest,
  options: { state?: ContentState; hash?: string; day?: DayKey; report?: ContentRecord['report'] } = {}
): Promise<ContentRecord> => {
  const state = options.state ?? 'APPROVED';
  const hash = options.hash ?? manifest.contentHash;
  const record: ContentRecord = {
    contentHash: hash,
    state,
    manifest,
    report: options.report ?? null,
    importedBy: MOD_ID,
    importedAt: 1,
    approvedBy: state === 'APPROVED' ? MOD_ID : null,
    approvedAt: state === 'APPROVED' ? 2 : null,
  };
  await p.redis.set(Keys.content(hash), JSON.stringify(record));
  await p.redis.hSet(Keys.queue(), { [options.day ?? manifest.dayKey]: hash });
  return record;
};

/** A platform at `startMs` with publishing enabled, a moderator, and approved content for `days`. */
export const setup = async (
  startMs: number,
  days: DayKey[],
  settings: Partial<Settings> = {}
): Promise<TestPlatform> => {
  const p = createTestPlatform(startMs);
  p.reddit.moderators.add(MOD_ID);
  await writeSettings(p, settings);
  for (const day of days) await queueContent(p, manifestFor(day));
  return p;
};

export const readPublication = async (p: TestPlatform, dayKey: DayKey): Promise<PublicationRecord | null> =>
  parsePublication(await p.redis.get(Keys.publish(dayKey)));

export const readPost = (p: TestPlatform, postId: string): Promise<PostRecord | null> => readStoredPost(p, postId);

export const readChallenge = async (p: TestPlatform, challengeId: string): Promise<ChallengeRecord | null> => {
  const raw = await p.redis.get(Keys.challenge(challengeId));
  return raw === undefined ? null : (JSON.parse(raw) as ChallengeRecord);
};

export const readContent = async (p: TestPlatform, hash: string): Promise<ContentRecord | null> => {
  const raw = await p.redis.get(Keys.content(hash));
  return raw === undefined ? null : (JSON.parse(raw) as ContentRecord);
};

/** Adds a post to the fake subreddit, keeping the listing newest first. */
export const addAppPost = (p: TestPlatform, post: Partial<AppPost> & { postId: string; createdAtMs: number }): void => {
  p.reddit.posts.push({ title: 'other', postData: null, removed: false, body: '', ...post });
  p.reddit.posts.sort((a, b) => b.createdAtMs - a.createdAtMs);
};

export const matchingPost = (manifest: DailyManifest, postId: string, createdAtMs: number): AppPost => ({
  postId,
  createdAtMs,
  title: manifest.title,
  postData: postDataFor(manifest),
  removed: false,
});

/**
 * Holds every Reddit create until released, so a test can act while a
 * create is in flight. `calls` counts creates that started.
 */
export const holdCreates = (p: TestPlatform): { started: Promise<void>; release: () => void; calls: () => number } => {
  const original = p.reddit.submitDailyPost;
  let release = (): void => undefined;
  let entered = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  p.reddit.submitDailyPost = async (input) => {
    calls += 1;
    entered();
    await opened;
    return original(input);
  };
  return { started, release: () => release(), calls: () => calls };
};

/** Counts listing calls (reconciliation scans). */
export const countListings = (p: TestPlatform): (() => number) => {
  const original = p.reddit.listRecentAppPosts;
  let calls = 0;
  p.reddit.listRecentAppPosts = async (limit) => {
    calls += 1;
    return original(limit);
  };
  return () => calls;
};
