import type { VerifiedReceipt } from '../../shared/contracts/api.ts';
import type { ResultsModel } from './session.ts';

/**
 * What a results screen may claim, as data (ACCEPTANCE "Client and
 * accessibility cases": local, submitting, verified, practice, expired or
 * void, shown accurately). Only ResultsVerified carries a receipt, and only
 * a receipt's numbers are ever called verified (R12).
 */

export type ResultTone = 'practice' | 'pending' | 'retry' | 'verified' | 'unranked';
export type ResultIcon = 'leaf' | 'clock' | 'refresh' | 'check' | 'alert';

export type ResultStatus = {
  tone: ResultTone;
  icon: ResultIcon;
  /** Short state in words, e.g. "Verified" or "Expired · not ranked". */
  label: string;
  detail: string;
  /** Where the big number comes from. */
  scoreSource: 'receipt' | 'local';
  /** The caption under the big number. */
  scoreCaption: string;
};

const RETRY_DETAIL = (code: string | null, kind: string, message: string): string => {
  if (kind === 'network' || kind === 'timeout') return 'The connection dropped before the server answered. Your run is saved on this device.';
  if (code === 'RUN_TOO_EARLY') return 'The round is still closing on the server. Sending again in a moment.';
  if (code === 'VERIFICATION_BUSY') return 'The server is busy replaying runs. Sending again in a moment.';
  if (code === 'RATE_LIMITED') return 'Too many submissions at once. Sending again shortly.';
  if (code === 'STORAGE_UNAVAILABLE') return 'The server could not save results just now. Your run is saved on this device.';
  return message || 'Not confirmed yet. Your run is saved on this device.';
};

export const resultStatus = (model: ResultsModel): ResultStatus => {
  const practice = model.result.session.mode === 'practice';
  const local = (label: string, detail: string, tone: ResultTone, icon: ResultIcon, caption: string): ResultStatus => ({
    tone,
    icon,
    label,
    detail,
    scoreSource: 'local',
    scoreCaption: caption,
  });
  switch (model.screen) {
    case 'ResultsLocal':
      if (practice) return local('Practice', 'Practice runs are never ranked.', 'practice', 'leaf', 'logs banked · practice');
      if (model.result.endedEarly) {
        return local('Local only', 'The round stopped early, so it can’t be ranked.', 'unranked', 'alert', 'logs banked · local score');
      }
      return local('Pending', 'Sending your run to be verified…', 'pending', 'clock', 'logs banked · not yet verified');
    case 'Submitting':
      return local('Verifying', 'The river server is replaying your run…', 'pending', 'clock', 'logs banked · not yet verified');
    case 'SubmissionRetry':
      return local(
        'Not confirmed yet',
        RETRY_DETAIL(model.error.code, model.error.kind, model.error.message),
        'retry',
        'refresh',
        'logs banked · not yet verified'
      );
    case 'ResultsVerified':
      return {
        tone: 'verified',
        icon: 'check',
        label: 'Verified',
        detail: 'The server replayed your run and recorded it.',
        scoreSource: 'receipt',
        scoreCaption: 'logs banked · verified',
      };
    case 'ResultsUnranked': {
      const label =
        model.reason === 'expired' ? 'Expired · not ranked' : model.reason === 'void' ? 'Day void · not ranked' : 'Not ranked';
      return local(label, model.message, 'unranked', 'alert', 'logs banked · local score');
    }
  }
};

/** The numbers a results screen shows: the receipt's when verified, otherwise the local engine's. */
export const resultNumbers = (
  model: ResultsModel
): { score: number | null; bestHaul: number | null; bridgesBuilt: number | null; receipt: VerifiedReceipt | null } => {
  if (model.screen === 'ResultsVerified') {
    const r = model.receipt;
    return { score: r.score, bestHaul: r.bestHaul, bridgesBuilt: r.bridgesBuilt, receipt: r };
  }
  const s = model.result.summary;
  return { score: s?.score ?? null, bestHaul: s?.bestHaul ?? null, bridgesBuilt: s?.bridgesBuilt ?? null, receipt: null };
};

/** The engine's per-tick view of a played round (from `traceRoute`), as far as the stats need it. */
export type TraceFacts = {
  ticks: number;
  deposits: readonly { tick: number; count: number }[];
  builds: readonly { tick: number }[];
  pickups: readonly unknown[];
  carriedAtEnd: number;
};

export type ResultDetails = {
  score: number | null;
  bestHaul: number | null;
  /** Deposits made (trips banked). */
  trips: number;
  bridgesBuilt: number | null;
  logsSpent: number;
  /** Elapsed round time of the first deposit, or null when nothing was banked. */
  firstDepositMs: number | null;
  collected: number;
  totalLogs: number;
  carriedAtEnd: number;
  /** An honest line when logs were still carried at the end, else null. */
  carriedNote: string | null;
  /** The haul timeline: each deposit and bridge build at its round time. */
  timeline: { deposits: { atMs: number; count: number }[]; builds: { atMs: number }[]; durationMs: number };
};

const TICK_MS = 1000 / 30;
const ROUND_MS = 60_000;
const atMs = (tick: number): number => Math.round((tick + 1) * TICK_MS);

/** Round time as m:ss (0:04, 1:00). */
export const formatClock = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * Everything the results cards and timeline say, from the local engine
 * replay of the transcript (the same for practice and verified rounds); only
 * the score, best haul and bridges come from the receipt when verified.
 */
export const resultDetails = (model: ResultsModel, trace: TraceFacts | null): ResultDetails => {
  const numbers = resultNumbers(model);
  const summary = model.result.summary;
  const totalLogs = model.result.session.manifest.logs.length;
  const collected = summary?.pickups ?? trace?.pickups.length ?? 0;
  const banked = summary?.score ?? 0;
  const spent = summary?.spentLogs ?? 0;
  const carriedAtEnd = trace ? trace.carriedAtEnd : Math.max(0, collected - banked - spent);
  const when = model.result.endedEarly ? 'when the round ended' : 'when time ran out';
  const carriedNote =
    carriedAtEnd > 0 ? `${carriedAtEnd} ${carriedAtEnd === 1 ? 'log was' : 'logs were'} still on your back ${when}` : null;
  const firstTick = summary?.firstDepositTick ?? trace?.deposits[0]?.tick ?? null;
  return {
    score: numbers.score,
    bestHaul: numbers.bestHaul,
    trips: summary?.deposits ?? trace?.deposits.length ?? 0,
    bridgesBuilt: numbers.bridgesBuilt,
    logsSpent: spent,
    firstDepositMs: firstTick === null ? null : atMs(firstTick),
    collected,
    totalLogs,
    carriedAtEnd,
    carriedNote,
    timeline: {
      deposits: (trace?.deposits ?? []).map((d) => ({ atMs: atMs(d.tick), count: d.count })),
      builds: (trace?.builds ?? []).map((b) => ({ atMs: atMs(b.tick) })),
      durationMs: ROUND_MS,
    },
  };
};
