import { createHash } from 'node:crypto';
import type { InputSample } from '../../shared/contracts/engine.ts';
import {
  LIVE_RETENTION_MS,
  LiveKeys,
  RULES_LIVE,
  type LiveMatchRecord,
  type LiveResultResponse,
} from '../../shared/contracts/live.ts';
import { HASH_PATTERN, ID_PATTERN } from '../../shared/contracts/manifest.ts';
import type { RedisPort } from '../../shared/contracts/platform.ts';
import { RUN_MS, isDayKey } from '../../shared/contracts/time.ts';
import type { ExpiringValueWriter } from './expiry.ts';
import { decodeJson, readJson, type StoreDeps } from './json.ts';

/**
 * Live match storage (contract C7, D-037). Every live key expires at the
 * match's finish + LIVE_RETENTION_MS by absolute native TTL. Live keys are
 * deliberately not put in the cleanup index (D-038): live volume would
 * swamp it, and EXPIRE/expireTime were verified on the real platform.
 *  - live:match:{id}        LiveMatchRecord (slot index = position)
 *  - live:round:{start}     sorted set matchId -> room index
 *  - live:in:{id}:{slot}    hash sample -> "dir" | "dir!" (first write wins)
 *  - live:user:{user}       the caller's current or next match ID
 *  - live:result:{id}       the computed result, written once
 */

export const LIVE_MATCH_ID = /^\d{10,15}-\d{1,4}$/;

/**
 * A deleted player's seat keeps its slot and inputs (so everyone else's
 * replay and standings stay exactly the same) but loses its identity.
 */
export const LIVE_TOMBSTONE_NAME = 'Deleted player';
export const liveTombstoneId = (slot: number): string => `deleted:${slot}`;
export const isLiveTombstone = (userId: string): boolean => userId.startsWith('deleted:');

/**
 * A logged-out guest's live seat (D-046): `guest:` and the first 16 hex
 * characters of SHA-256 over the loid. The loid itself is never stored;
 * the seat ID keys the guest's match pointer, rate limits and stand-in name.
 */
export const GUEST_SEAT = /^guest:[0-9a-f]{16}$/;
export const guestSeatId = (loid: string): string =>
  `guest:${createHash('sha256').update(`bb-guest:${loid}`).digest('hex').slice(0, 16)}`;
export const isGuestSeat = (seatId: string): boolean => seatId.startsWith('guest:');

/** Deterministic match ID for a round's room: `${roundStartMs}-${roomIndex}`. */
export const liveMatchId = (roundStartMs: number, roomIndex: number): string => `${roundStartMs}-${roomIndex}`;

export const liveFinishAt = (roundStartMs: number): number => roundStartMs + RUN_MS;
export const liveExpiresAt = (roundStartMs: number): number => liveFinishAt(roundStartMs) + LIVE_RETENTION_MS;

// ------------------------------------------------------------ match records

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

export const isLiveMatchRecord = (value: unknown): value is LiveMatchRecord =>
  isObj(value) &&
  typeof value.matchId === 'string' &&
  LIVE_MATCH_ID.test(value.matchId) &&
  isDayKey(value.dayKey) &&
  typeof value.challengeId === 'string' &&
  ID_PATTERN.test(value.challengeId) &&
  typeof value.contentHash === 'string' &&
  HASH_PATTERN.test(value.contentHash) &&
  value.rulesVersion === RULES_LIVE &&
  Number.isSafeInteger(value.roundStartMs) &&
  Number.isSafeInteger(value.roomIndex) &&
  (value.roomIndex as number) >= 0 &&
  Array.isArray(value.slots) &&
  value.slots.length <= 8 &&
  value.slots.every(
    (slot) =>
      isObj(slot) &&
      typeof slot.userId === 'string' &&
      slot.userId.length > 0 &&
      typeof slot.displayName === 'string' &&
      Number.isSafeInteger(slot.joinedAt)
  );

export const readMatch = async (deps: StoreDeps, matchId: string): Promise<LiveMatchRecord | null> => {
  if (!LIVE_MATCH_ID.test(matchId)) return null;
  const record = await readJson(deps, LiveKeys.match(matchId), 'live match', isLiveMatchRecord);
  return record && record.matchId === matchId ? record : null;
};

export const putMatch = async (writer: Pick<ExpiringValueWriter, 'set'>, match: LiveMatchRecord): Promise<void> => {
  await writer.set(LiveKeys.match(match.matchId), JSON.stringify(match), { expireAtMs: liveExpiresAt(match.roundStartMs) });
};

/** The round's rooms in room order. */
export const readRoundRooms = async (redis: RedisPort, roundStartMs: number): Promise<{ matchId: string; roomIndex: number }[]> =>
  (await redis.zRange(LiveKeys.round(roundStartMs), 0, -1))
    .filter((row) => LIVE_MATCH_ID.test(row.member) && Number.isSafeInteger(row.score))
    .map((row) => ({ matchId: row.member, roomIndex: row.score }))
    .sort((a, b) => a.roomIndex - b.roomIndex);

// ------------------------------------------------------------ inputs

/** Stored form of one sample: the direction, with "!" for a build press. */
export const encodeSample = (direction: number, build: boolean): string => `${direction}${build ? '!' : ''}`;

const SAMPLE_VALUE = /^(\d{1,3})(!?)$/;

export const decodeSample = (sample: number, value: string | undefined): InputSample | null => {
  if (value === undefined) return null;
  const match = SAMPLE_VALUE.exec(value);
  if (!match) return null;
  const direction = Number(match[1]);
  return direction <= 256 ? { sample, direction, build: match[2] === '!' } : null;
};

/**
 * Stores each sample only if the slot has no value for it yet (first write
 * wins, HSETNX per field, D-038). Returns the samples it stored and, for the
 * rest, the value already held, so a resend of the same value can be
 * acknowledged.
 *
 * With `commit`, the clock is re-read immediately before the writes are
 * issued (D-042): a sample whose commit would start after its
 * `latestCommitAt` is not written and is returned in `late`, so a stored
 * value always lands well before the sample is final.
 */
export const storeFirstSamples = async (
  redis: RedisPort,
  matchId: string,
  slot: number,
  values: ReadonlyMap<number, string>,
  commit?: { now: () => number; latestCommitAt: (sample: number) => number }
): Promise<{ stored: number[]; existing: Map<number, string>; late: number[] }> => {
  const key = LiveKeys.inputs(matchId, slot);
  const at = commit?.now();
  const inTime = (sample: number): boolean => at === undefined || at <= commit!.latestCommitAt(sample);
  const entries = [...values].filter(([sample]) => inTime(sample));
  const late = [...values.keys()].filter((sample) => !inTime(sample));
  const set = await Promise.all(entries.map(([sample, value]) => redis.hSetNX(key, String(sample), value)));
  const stored = entries.filter((_, i) => set[i]).map(([sample]) => sample);
  const taken = entries.filter((_, i) => !set[i]).map(([sample]) => sample);
  const held = await Promise.all(taken.map((sample) => redis.hGet(key, String(sample))));
  const existing = new Map<number, string>();
  taken.forEach((sample, i) => {
    const value = held[i];
    if (value !== undefined) existing.set(sample, value);
  });
  return { stored, existing, late };
};

/** Every stored sample for one slot, by sample index (invalid values dropped). */
export const readSlotInputs = async (redis: RedisPort, matchId: string, slot: number): Promise<Map<number, InputSample>> => {
  const raw = await redis.hGetAll(LiveKeys.inputs(matchId, slot));
  const samples = new Map<number, InputSample>();
  for (const [field, value] of Object.entries(raw)) {
    const sample = Number(field);
    if (!Number.isSafeInteger(sample) || sample < 0 || sample > 599 || String(sample) !== field) continue;
    const decoded = decodeSample(sample, value);
    if (decoded) samples.set(sample, decoded);
  }
  return samples;
};

// ------------------------------------------------------------ results

export type StoredLiveResult = Omit<LiveResultResponse, 'me'>;

const isStoredLiveResult = (value: unknown): value is StoredLiveResult =>
  isObj(value) &&
  typeof value.matchId === 'string' &&
  isDayKey(value.dayKey) &&
  Array.isArray(value.standings) &&
  typeof value.finalStateHash === 'string';

export const readLiveResult = async (deps: StoreDeps, matchId: string): Promise<StoredLiveResult | null> => {
  const raw = await deps.redis.get(LiveKeys.result(matchId));
  return raw === undefined ? null : decodeJson(deps, raw, 'live result', isStoredLiveResult);
};

/** Writes the result only if none is stored; true when this call stored it. */
export const putLiveResultOnce = async (
  redis: RedisPort,
  result: StoredLiveResult,
  roundStartMs: number
): Promise<boolean> => {
  return redis.set(LiveKeys.result(result.matchId), JSON.stringify(result), {
    nx: true,
    expireAtMs: liveExpiresAt(roundStartMs),
  });
};
