import type { BootstrapResponse } from '../../shared/contracts/api.ts';
import { noDailyCopy } from './format.ts';
import { isApiRequestError } from './api.ts';
import type { UnrankedReason } from './session.ts';

/**
 * Maps failures to distinct, recoverable UI states (ACCEPTANCE "Client and
 * accessibility cases"): bootstrap failure, unavailable challenge, asset
 * failure and session-start problems each get their own kind, title and
 * actions. Expired and rejected submissions become unranked results.
 */

export type ErrorKind = 'bootstrap' | 'unavailable' | 'assets' | 'auth' | 'closed' | 'busy' | 'session';

export type ErrorInfo = {
  kind: ErrorKind;
  title: string;
  message: string;
  /** Offer "Try again" (reload bootstrap). */
  retry: boolean;
  /** Offer Reddit sign-in. */
  signIn: boolean;
  /** Offer practice instead (a playable challenge is loaded). */
  practice: boolean;
  /** Another day's challenge the player can practice instead (bootstrap.practiceAlternative). */
  alternative: { dayKey: string; title: string } | null;
  /** Offer the bundled training river (always possible: it runs on the device). */
  training: boolean;
};

const info = (kind: ErrorKind, title: string, message: string, extra: Partial<ErrorInfo> = {}): ErrorInfo => ({
  kind,
  title,
  message,
  retry: true,
  signIn: false,
  practice: false,
  alternative: null,
  training: false,
  ...extra,
});

export const describeBootError = (error: unknown): ErrorInfo => {
  if (isApiRequestError(error) && error.kind === 'api' && error.code === 'CHALLENGE_UNAVAILABLE') {
    return info('unavailable', 'This river is closed', error.message);
  }
  const offline = isApiRequestError(error) && (error.kind === 'network' || error.kind === 'timeout');
  return info(
    'bootstrap',
    'Couldn’t load the river',
    offline
      ? 'The game server didn’t answer. Check your connection and try again.'
      : 'Something went wrong while loading today’s challenge. Try again in a moment.'
  );
};

/** No playable daily on this post: never a dead end, practice is always offered. */
export const describeUnavailable = (boot: BootstrapResponse): ErrorInfo => {
  const copy = noDailyCopy(boot);
  return info('unavailable', copy.title, copy.detail, {
    retry: copy.retry,
    training: true,
    alternative: boot.practiceAlternative ? { dayKey: boot.practiceAlternative.dayKey, title: boot.practiceAlternative.title } : null,
  });
};

export const describeAssetError = (): ErrorInfo =>
  info('assets', 'The game didn’t load', 'Some game files failed to download. Try again; nothing was ranked.');

/** A failed ranked start. Nothing was played, so every case can go back or retry. */
export const describeStartError = (error: unknown): ErrorInfo => {
  if (!isApiRequestError(error)) return info('session', 'Couldn’t start the run', 'Something went wrong. Try again.');
  switch (error.code) {
    case 'AUTH_REQUIRED':
      return info('auth', 'Sign in to play ranked', 'Ranked runs need a Reddit account. You can practice without one.', {
        signIn: true,
        practice: true,
        retry: false,
      });
    case 'DAILY_CLOSED':
      return info('closed', 'Ranked play has closed for this day', 'You can still practice this map.', { practice: true, retry: false });
    case 'CHALLENGE_UNAVAILABLE':
    case 'VERSION_MISMATCH':
      return info('unavailable', 'This challenge can’t be ranked', error.message, { practice: true });
    case 'RATE_LIMITED':
    case 'STORAGE_UNAVAILABLE':
    case 'VERIFICATION_BUSY':
      return info('busy', 'The river is busy', 'Too many runs at once. Wait a few seconds and try again.', { practice: true });
    case 'RUN_ACTIVE':
      return info('session', 'A ranked run is already going', 'Finish or wait out your other ranked run (it lasts about a minute), then try again.', {
        practice: true,
      });
    default:
      return error.kind === 'network' || error.kind === 'timeout'
        ? info('session', 'Couldn’t reach the river', 'Your run was not started. Check your connection and try again.', { practice: true })
        : info('session', 'Couldn’t start the run', error.message, { practice: true });
  }
};

/**
 * Whether a submission failure can still become ranked. `deadlineMs` is the
 * last instant worth retrying: submitBy plus the processing window, because
 * a timely first receipt whose response was lost may still be verified.
 */
export const submissionOutcome = (
  error: unknown,
  nowMs: number,
  deadlineMs: number
): { kind: 'retry' } | { kind: 'unranked'; reason: UnrankedReason; message: string } => {
  if (isApiRequestError(error)) {
    // D-027: expired, abandoned and timed-out verification are RUN_EXPIRED;
    // a voided day is DAILY_CLOSED; exclusions are a neutral CONFLICT.
    if (error.code === 'RUN_EXPIRED') return { kind: 'unranked', reason: 'expired', message: error.message };
    if (error.code === 'DAILY_CLOSED') return { kind: 'unranked', reason: 'void', message: error.message };
    if (error.code === 'CHALLENGE_UNAVAILABLE') return { kind: 'unranked', reason: 'unavailable', message: error.message };
    if (!error.retryable) return { kind: 'unranked', reason: 'rejected', message: error.message };
  }
  if (nowMs > deadlineMs) {
    return { kind: 'unranked', reason: 'expired', message: 'The submission window closed before the server confirmed this run.' };
  }
  return { kind: 'retry' };
};
