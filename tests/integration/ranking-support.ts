/**
 * Shared fixtures for the A31 ranking and submission tests (test-only;
 * never imported by src). Real engine transcripts come from the golden
 * replay fixtures (tests/fixtures/replays), replayed on the m0 map re-dated
 * to the test day: the map content is identical, so the engine's scores
 * are the fixtures' scores.
 */
import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import {
  idleFrames,
  type ApiError,
  type InputFrame,
  type RunStartResponse,
  type RunSubmission,
  type VerifiedReceipt,
} from '../../src/shared/contracts/api.ts';
import { postDataFor, withContentHash, type DailyManifest, type DailyPostData } from '../../src/shared/contracts/manifest.ts';
import { Keys, type ChallengeRecord, type PostRecord, type RunRecord } from '../../src/shared/contracts/storage.ts';
import { addDays, dailyNumber, dayWindow, isoOf, parseIso, type DayKey } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestPlatform, type TestPlatform } from '../../src/server/platform/fakes.ts';
import { decodeRuns, type SampleRun } from '../fixtures/replays/support.ts';

export const LAUNCH: DayKey = '2026-12-04';
export const TODAY: DayKey = '2026-12-10';
export const YESTERDAY = addDays(TODAY, -1);
/** Noon UTC on TODAY (also a rate-limit window boundary). */
export const NOON = dayWindow(TODAY).opensAt + 12 * 3_600_000;

const M0 = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

/** The m0 map re-dated to `day` and re-hashed. */
export const manifestFor = (day: DayKey): DailyManifest => {
  const { contentHash: _old, ...body } = M0;
  const win = dayWindow(day);
  return withContentHash({
    ...body,
    challengeId: `bb-${day}`,
    dailyNumber: dailyNumber(LAUNCH, day),
    dayKey: day,
    title: `Day ${day}`,
    opensAt: isoOf(win.opensAt),
    closesAt: isoOf(win.closesAt),
  });
};

// ------------------------------------------------------------ transcripts

type Golden = { name: string; frames: SampleRun[]; expectedSummary: { score: number }; manifest: { path?: string } };

const golden = (name: string): Golden =>
  JSON.parse(readFileSync(new URL(`../fixtures/replays/${name}.json`, import.meta.url), 'utf8')) as Golden;

/** Real m0 transcripts and the scores the engine derives for them. */
export const TRANSCRIPTS = {
  /** score 15, one bridge */
  bridge: golden('bridge-path'),
  /** score 12 */
  capacity: golden('full-capacity'),
  /** score 9 */
  banking: golden('basic-banking'),
  /** score 2, deposit on the final tick */
  finalTick: golden('final-tick-deposit'),
  /** score 2, a different transcript */
  insufficient: golden('insufficient-resources'),
} as const;
export type TranscriptName = keyof typeof TRANSCRIPTS | 'idle';

export const framesOf = (name: TranscriptName): InputFrame[] =>
  name === 'idle' ? idleFrames() : decodeRuns(TRANSCRIPTS[name].frames);

export const scoreOf = (name: TranscriptName): number => (name === 'idle' ? 0 : TRANSCRIPTS[name].expectedSummary.score);

// ------------------------------------------------------------ platform

export type Seeded = { manifest: DailyManifest; postId: string; postData: DailyPostData };

/** Seeds what daily publishing (A50) writes: frozen challenge, day index, canonical post. */
export const seedDay = async (
  p: TestPlatform,
  day: DayKey,
  options: { voided?: ChallengeRecord['voided'] } = {}
): Promise<Seeded> => {
  const manifest = manifestFor(day);
  const record: ChallengeRecord = { manifest, frozenAt: dayWindow(day).opensAt + 2_000, voided: options.voided ?? null };
  await p.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify(record));
  await p.redis.hSet(Keys.dayChallenge(), { [day]: manifest.challengeId });
  const postId = `t3_${day.replaceAll('-', '')}`;
  const post: PostRecord = {
    postId,
    dayKey: day,
    challengeId: manifest.challengeId,
    contentHash: manifest.contentHash,
    rulesVersion: manifest.rulesVersion,
    canonical: true,
    removedAt: null,
  };
  await p.redis.set(Keys.post(postId), JSON.stringify(post));
  return { manifest, postId, postData: postDataFor(manifest) };
};

export type World = { p: TestPlatform; app: Hono; today: Seeded };

export const world = async (now = NOON): Promise<World> => {
  const p = createTestPlatform(now);
  const today = await seedDay(p, dayKeyAt(now));
  return { p, app: createApp(p), today };
};

const dayKeyAt = (ms: number): DayKey => isoOf(ms).slice(0, 10);

/** Opens a post as `userId` (undefined = logged out). */
export const visit = (p: TestPlatform, post: Pick<Seeded, 'postId' | 'postData'>, userId?: string): void =>
  p.as({ postId: post.postId, postData: post.postData, userId, username: userId ? `name_${userId}` : undefined });

export type Reply<T> = { status: number; body: T };

export const call = async <T>(app: Hono, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply<T>> => {
  const res = await app.request(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, body: (await res.json()) as T };
};

export const startRun = async (app: Hono): Promise<RunStartResponse> => {
  const res = await call<RunStartResponse>(app, 'POST', '/api/runs/start', {});
  if (res.status !== 200) throw new Error(`start failed: ${JSON.stringify(res.body)}`);
  return res.body;
};

/** The exact body the client sends (serialized once; retries resend these bytes). */
export const submissionBody = (run: RunStartResponse, frames: InputFrame[], overrides: Partial<RunSubmission> = {}): string =>
  JSON.stringify({
    runId: run.runId,
    contentHash: run.contentHash,
    rulesVersion: run.rulesVersion,
    frames,
    ...overrides,
  });

export const submit = (app: Hono, body: string) =>
  call<VerifiedReceipt & ApiError>(app, 'POST', '/api/runs/submit', body);

/** Starts a run as the current identity, moves the clock to its finish and submits `name`. */
export const playRun = async (w: World, name: TranscriptName) => {
  const run = await startRun(w.app);
  w.p.clock.set(parseIso(run.finishAt) ?? 0);
  const body = submissionBody(run, framesOf(name));
  return { run, body, reply: await submit(w.app, body) };
};

export const storedRun = async (p: TestPlatform, runId: string): Promise<RunRecord> =>
  JSON.parse((await p.redis.get(Keys.run(runId))) ?? 'null') as RunRecord;
