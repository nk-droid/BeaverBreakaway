import { IDLE_DIRECTION, INPUT_SAMPLES, type InputFrame } from '../../shared/contracts/api.ts';
import type { RunSummary } from '../../shared/contracts/engine.ts';
import { isRulesVersion, type RulesVersion } from '../../shared/contracts/rules.ts';
import { PROCESSING_DEADLINE_MS, isDayKey, parseIso, type DayKey } from '../../shared/contracts/time.ts';
import { readJson, writeJson } from './storage.ts';

/**
 * Finished ranked transcripts that have not been confirmed by the server,
 * kept on this device (keyed by run ID) so a reload or lost connection can
 * resubmit the exact same samples within the deadline (BACKEND "Ranked
 * session lifecycle" 8). Only server-issued ranked runs are stored: a
 * practice or guest result never enters this store, so it can never be
 * promoted into a ranked result later (R14).
 */

export type PendingRun = {
  v: 1;
  runId: string;
  challengeId: string;
  dayKey: DayKey;
  contentHash: string;
  rulesVersion: RulesVersion;
  finishAt: string;
  submitBy: string;
  /** Compact transcript (see encodeFrames). */
  frames: string;
  /** The local engine summary, shown while unconfirmed. Never used as a ranked score. */
  localScore: number | null;
  savedAt: number;
};

const KEY = 'pending';
/** A few runs at most; older ones are dropped first. */
const MAX_PENDING = 4;

/**
 * Two base-36 characters per sample: direction * 2 + build. 600 samples
 * become 1,200 characters instead of ~25 KB of JSON.
 */
export const encodeFrames = (frames: readonly InputFrame[]): string =>
  frames.map((f) => (f.direction * 2 + (f.build ? 1 : 0)).toString(36).padStart(2, '0')).join('');

export const decodeFrames = (text: string): InputFrame[] | null => {
  if (typeof text !== 'string' || text.length !== INPUT_SAMPLES * 2 || !/^[0-9a-z]+$/.test(text)) return null;
  const frames: InputFrame[] = [];
  for (let i = 0; i < INPUT_SAMPLES; i += 1) {
    const value = parseInt(text.slice(i * 2, i * 2 + 2), 36);
    const direction = value >> 1;
    if (!Number.isInteger(value) || direction > IDLE_DIRECTION) return null;
    frames.push({ sample: i, direction, build: (value & 1) === 1 });
  }
  return frames;
};

const isPendingRun = (value: unknown): value is PendingRun => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.runId === 'string' &&
    /^[A-Za-z0-9_-]{16,64}$/.test(v.runId) &&
    typeof v.challengeId === 'string' &&
    isDayKey(v.dayKey) &&
    typeof v.contentHash === 'string' &&
    isRulesVersion(v.rulesVersion) &&
    parseIso(v.finishAt) !== null &&
    parseIso(v.submitBy) !== null &&
    typeof v.frames === 'string' &&
    decodeFrames(v.frames) !== null &&
    (v.localScore === null || typeof v.localScore === 'number') &&
    typeof v.savedAt === 'number'
  );
};

/** Every stored pending run that still parses, newest first. */
export const loadPending = (): PendingRun[] => {
  const raw = readJson(KEY);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  return Object.values(raw as Record<string, unknown>)
    .filter(isPendingRun)
    .sort((a, b) => b.savedAt - a.savedAt);
};

const store = (runs: PendingRun[]): void => {
  const kept = runs.sort((a, b) => b.savedAt - a.savedAt).slice(0, MAX_PENDING);
  writeJson(KEY, kept.length === 0 ? null : Object.fromEntries(kept.map((r) => [r.runId, r])));
};

export type RankedTranscript = {
  runId: string;
  challengeId: string;
  dayKey: DayKey;
  contentHash: string;
  rulesVersion: RulesVersion;
  finishAt: string;
  submitBy: string;
  frames: readonly InputFrame[];
  summary: RunSummary | null;
};

/** Stores a finished ranked transcript (exactly 600 samples) until the server settles it. */
export const savePending = (run: RankedTranscript, nowMs: number): boolean => {
  if (run.frames.length !== INPUT_SAMPLES) return false;
  const entry: PendingRun = {
    v: 1,
    runId: run.runId,
    challengeId: run.challengeId,
    dayKey: run.dayKey,
    contentHash: run.contentHash,
    rulesVersion: run.rulesVersion,
    finishAt: run.finishAt,
    submitBy: run.submitBy,
    frames: encodeFrames(run.frames),
    localScore: run.summary?.score ?? null,
    savedAt: nowMs,
  };
  if (!isPendingRun(entry)) return false;
  store([...loadPending().filter((r) => r.runId !== run.runId), entry]);
  return true;
};

export const removePending = (runId: string): void => {
  store(loadPending().filter((r) => r.runId !== runId));
};

/** The last instant a retry can still be ranked: submitBy plus the processing window (D-009). */
export const pendingDeadline = (run: PendingRun): number => (parseIso(run.submitBy) ?? 0) + PROCESSING_DEADLINE_MS;

export const pendingFrames = (run: PendingRun): InputFrame[] => decodeFrames(run.frames) ?? [];

/** Run records live 24 hours after the round (Retention.runAfterFinishMs); after that there is nothing to recover. */
const RUN_RECORD_MS = 24 * 60 * 60 * 1000;

/**
 * Which saved runs are worth sending again at `nowMs`. Within a day of the
 * round the server still holds the run and answers with its receipt or its
 * settled error (even past the deadline, an accepted run returns its
 * receipt); older transcripts are dropped quietly.
 */
export const recoverable = (runs: readonly PendingRun[], nowMs: number): { send: PendingRun[]; drop: PendingRun[] } => {
  const send: PendingRun[] = [];
  const drop: PendingRun[] = [];
  for (const run of runs) {
    const finishedAt = parseIso(run.finishAt) ?? 0;
    (nowMs - finishedAt > RUN_RECORD_MS ? drop : send).push(run);
  }
  return { send, drop };
};
