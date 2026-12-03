/**
 * UTC day identity and every competition timing rule.
 *
 * All times are epoch milliseconds supplied by the caller (the server's
 * injected clock). Shared code never reads a clock. Boundaries follow
 * ACCEPTANCE_AND_TESTS.md "Midnight cases": a run's finish and submit-by
 * instants are both inclusive.
 */

export const DAY_MS = 86_400_000;
/** Ranked rounds start this long after the server issues them. */
export const START_DELAY_MS = 3_000;
/** A ranked round lasts exactly 60 seconds. */
export const RUN_MS = 60_000;
/** First receipt is accepted until this long after the scheduled finish. */
export const SUBMIT_ALLOWANCE_MS = 15_000;
/** Standings become final this long after the daily close. */
export const FINALIZE_AFTER_CLOSE_MS = 120_000;
/** Verification must finish within this long of a timely first receipt. */
export const PROCESSING_DEADLINE_MS = 30_000;
/** A verification owner lease; an expired lease may be reclaimed by the same input hash. */
export const VERIFY_LEASE_MS = 10_000;

export type DayKey = string;

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

/** Days since 1970-01-01 for a proleptic Gregorian date (H. Hinnant). */
const daysFromCivil = (y: number, m: number, d: number): number => {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
};

const civilFromDays = (z: number): [number, number, number] => {
  const zz = z + 719468;
  const era = Math.floor(zz / 146097);
  const doe = zz - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
};

const pad = (value: number, width: number): string =>
  String(value).padStart(width, '0');

export const isDayKey = (value: unknown): value is DayKey => {
  if (typeof value !== 'string') return false;
  const match = DAY_KEY.exec(value);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const back = civilFromDays(daysFromCivil(y, m, d));
  return back[0] === y && back[1] === m && back[2] === d;
};

/** The UTC calendar day containing an instant. */
export const dayKeyOf = (ms: number): DayKey => {
  const [y, m, d] = civilFromDays(Math.floor(ms / DAY_MS));
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
};

/** 00:00:00.000 UTC of a day. */
export const dayStartMs = (day: DayKey): number => {
  const match = DAY_KEY.exec(day);
  if (!match || !isDayKey(day)) throw new Error(`Not a day key: ${day}`);
  return daysFromCivil(Number(match[1]), Number(match[2]), Number(match[3])) * DAY_MS;
};

export const addDays = (day: DayKey, days: number): DayKey =>
  dayKeyOf(dayStartMs(day) + days * DAY_MS);

/** Whole UTC days from `from` to `to` (negative if `to` is earlier). */
export const daysBetween = (from: DayKey, to: DayKey): number =>
  Math.round((dayStartMs(to) - dayStartMs(from)) / DAY_MS);

/**
 * Daily #1 is the stored launch day. The number depends only on the
 * calendar, so a missed publication leaves a gap instead of reusing one.
 */
export const dailyNumber = (launchDay: DayKey, day: DayKey): number =>
  daysBetween(launchDay, day) + 1;

/** Millisecond-precision ISO-8601 in UTC, e.g. 2026-12-05T00:00:00.000Z. */
export const isoOf = (ms: number): string => {
  if (!Number.isSafeInteger(ms)) throw new Error(`Not an integer instant: ${ms}`);
  const day = Math.floor(ms / DAY_MS);
  const rest = ms - day * DAY_MS;
  const [y, m, d] = civilFromDays(day);
  const hh = Math.floor(rest / 3_600_000);
  const mm = Math.floor((rest % 3_600_000) / 60_000);
  const ss = Math.floor((rest % 60_000) / 1000);
  const mss = rest % 1000;
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}T${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}.${pad(mss, 3)}Z`;
};

/** Parses only the exact form isoOf produces; returns null otherwise. */
export const parseIso = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const match = ISO.exec(value);
  if (!match) return null;
  const [y, mo, d, h, mi, s, ms] = match.slice(1).map(Number) as [
    number, number, number, number, number, number, number,
  ];
  if (!isDayKey(`${match[1]}-${match[2]}-${match[3]}`) || h > 23 || mi > 59 || s > 59) {
    return null;
  }
  return daysFromCivil(y, mo, d) * DAY_MS + h * 3_600_000 + mi * 60_000 + s * 1000 + ms;
};

export type DayWindow = {
  dayKey: DayKey;
  opensAt: number;
  closesAt: number;
  finalizesAt: number;
};

export const dayWindow = (day: DayKey): DayWindow => {
  const opensAt = dayStartMs(day);
  const closesAt = opensAt + DAY_MS;
  return { dayKey: day, opensAt, closesAt, finalizesAt: closesAt + FINALIZE_AFTER_CLOSE_MS };
};

export type CompetitionState = 'SCHEDULED' | 'OPEN' | 'GRACE' | 'FINAL' | 'VOID';

/** Derived from server time and the void flag; a late job never extends it. */
export const competitionState = (
  nowMs: number,
  window: Pick<DayWindow, 'opensAt' | 'closesAt' | 'finalizesAt'>,
  voided: boolean
): CompetitionState => {
  if (voided) return 'VOID';
  if (nowMs < window.opensAt) return 'SCHEDULED';
  if (nowMs < window.closesAt) return 'OPEN';
  if (nowMs < window.finalizesAt) return 'GRACE';
  return 'FINAL';
};

export type RunWindow = { startAt: number; finishAt: number; submitBy: number };

/** Timing for a ranked run issued at `issuedAt`. */
export const runWindow = (issuedAt: number): RunWindow => {
  const startAt = issuedAt + START_DELAY_MS;
  const finishAt = startAt + RUN_MS;
  return { startAt, finishAt, submitBy: finishAt + SUBMIT_ALLOWANCE_MS };
};

/** A ranked start is allowed only if its assigned start is before the close. */
export const canStartRanked = (run: RunWindow, closesAt: number): boolean =>
  run.startAt < closesAt;

export type ReceiptTiming = 'TOO_EARLY' | 'TIMELY' | 'EXPIRED';

/** Classifies a first receipt; finishAt and submitBy are both inclusive. */
export const receiptTiming = (run: RunWindow, receivedAt: number): ReceiptTiming => {
  if (receivedAt < run.finishAt) return 'TOO_EARLY';
  if (receivedAt <= run.submitBy) return 'TIMELY';
  return 'EXPIRED';
};

/**
 * The last instant verification of a timely submission may complete: the
 * processing deadline after first receipt, capped by the day's finalization.
 */
export const verificationDeadline = (firstReceivedAt: number, finalizesAt: number): number =>
  Math.min(firstReceivedAt + PROCESSING_DEADLINE_MS, finalizesAt);
