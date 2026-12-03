import type { InputFrame } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, REPLAY_SAMPLES_PER_DAY, Retention } from '../../shared/contracts/storage.ts';
import { dayWindow, type DayKey } from '../../shared/contracts/time.ts';
import { expireAtAbsolute, setWithExpiry } from './expiry.ts';

/**
 * Bounded diagnostic replay samples (BACKEND "Redis record layout":
 * `replay:{day}:{user}`, seven days, at most REPLAY_SAMPLES_PER_DAY per
 * day). Only a player's verified personal-best transcript is kept, one per
 * player per day (a later improvement replaces it), for the first
 * REPLAY_SAMPLES_PER_DAY players of the day. Raw transcripts of other
 * retries are never stored. Best effort: never part of the score
 * transaction.
 */

/** Run-length frames: [direction, build 0|1, count], the golden-fixture format. */
export type FrameRun = [direction: number, build: 0 | 1, count: number];

export type ReplaySample = {
  runId: string;
  score: number;
  inputHash: string;
  frames: FrameRun[];
};

export const encodeFrames = (frames: readonly InputFrame[]): FrameRun[] => {
  const runs: FrameRun[] = [];
  for (const { direction, build } of frames) {
    const flag = build ? 1 : 0;
    const last = runs[runs.length - 1];
    if (last && last[0] === direction && last[1] === flag) last[2] += 1;
    else runs.push([direction, flag, 1]);
  }
  return runs;
};

export const decodeFrames = (runs: readonly FrameRun[]): InputFrame[] => {
  const frames: InputFrame[] = [];
  for (const [direction, build, count] of runs) {
    for (let i = 0; i < count; i += 1) frames.push({ sample: frames.length, direction, build: build === 1 });
  }
  return frames;
};

export const replayExpiresAt = (day: DayKey): number => dayWindow(day).closesAt + Retention.replayMs;

export type ReplayStoreOutcome = 'stored' | 'replaced' | 'full';

/** Stores (or replaces) the player's best-run sample for the day if the day's bound allows. */
export const storeReplaySample = async (
  deps: Pick<Deps, 'redis'>,
  day: DayKey,
  userId: string,
  sample: ReplaySample
): Promise<ReplayStoreOutcome> => {
  const key = Keys.replay(day, userId);
  const deadline = replayExpiresAt(day);
  const existing = await deps.redis.get(key);
  if (existing === undefined) {
    // INCR hands out unique slot numbers, so the bound holds under concurrency.
    const slot = await deps.redis.incrBy(Keys.replayCount(day), 1);
    await expireAtAbsolute(deps.redis, Keys.replayCount(day), deadline);
    if (slot > REPLAY_SAMPLES_PER_DAY) return 'full';
  }
  await setWithExpiry(deps.redis, key, JSON.stringify(sample), deadline);
  return existing === undefined ? 'stored' : 'replaced';
};
