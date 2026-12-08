import {
  isApiError,
  type AbandonRequest,
  type AbandonResponse,
  type ApiError,
  type ArchiveResponse,
  type BootstrapResponse,
  type ArchiveChallengeResponse,
  type ErrorCode,
  type LeaderboardResponse,
  type ProfileDeleteRequest,
  type ProfileDeleteResponse,
  type RunStartResponse,
  type RunStatusResponse,
  type RunSubmission,
  type VerifiedReceipt,
} from '../../shared/contracts/api.ts';
import type {
  LiveInputAck,
  LiveInputBatch,
  LiveJoinResponse,
  LiveLeaveRequest,
  LiveLeaveResponse,
  LiveMatchSnapshot,
  LiveResultResponse,
} from '../../shared/contracts/live.ts';
import type { DayKey } from '../../shared/contracts/time.ts';

/**
 * Typed client for every player endpoint (BACKEND "Endpoint inventory"),
 * on relative `/api` paths. Each attempt has a timeout. Retries use
 * exponential backoff with jitter and happen only when the server's error
 * envelope says `retryable` (waiting at least its `retryAfterMs`), or for a
 * lost response to a request that is safe to repeat (GETs, the exact same
 * submission body, abandon). Starting a run is never repeated blindly: a
 * lost start is recovered by reading bootstrap's `activeRun` instead.
 */

export type FailureKind =
  /** The server answered with the contract's error envelope. */
  | 'api'
  /** No response (offline, DNS, connection reset). */
  | 'network'
  /** No complete response within the attempt timeout. */
  | 'timeout'
  /** A response that is not the contract's JSON (proxy page, truncated body). */
  | 'bad-response'
  /** The caller cancelled. */
  | 'aborted';

export class ApiRequestError extends Error {
  readonly kind: FailureKind;
  /** HTTP status, or 0 when nothing was received. */
  readonly status: number;
  readonly api: ApiError | null;
  /** Attempts made, including the failing one. */
  attempts = 1;

  constructor(kind: FailureKind, message: string, status = 0, api: ApiError | null = null) {
    super(message);
    this.name = 'ApiRequestError';
    this.kind = kind;
    this.status = status;
    this.api = api;
  }

  get code(): ErrorCode | null {
    return this.api?.code ?? null;
  }

  /** Whether trying again later could succeed (server says so, or the transport failed). */
  get retryable(): boolean {
    if (this.kind === 'api') return this.api?.retryable ?? false;
    if (this.kind === 'bad-response') return this.status >= 500;
    return this.kind !== 'aborted';
  }

  get retryAfterMs(): number | null {
    return this.api?.retryAfterMs ?? null;
  }
}

export const isApiRequestError = (value: unknown): value is ApiRequestError => value instanceof ApiRequestError;

export type ApiClientOptions = {
  /** Path prefix; relative so requests stay on the web view's origin. */
  base?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Monotonic milliseconds, used only to honour call deadlines. */
  now?: () => number;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** A server hint longer than this is surfaced to the caller rather than waited out. */
  maxRetryAfterMs?: number;
};

export type CallOptions = {
  signal?: AbortSignal;
  /** Total attempts for this call (1 disables retries). */
  attempts?: number;
  timeoutMs?: number;
  /** Do not start a retry that would begin after this `now()` instant. */
  deadline?: number;
};

type Method = 'GET' | 'POST';
type RequestSpec = {
  method: Method;
  path: string;
  /** Serialized once, so every retry sends byte-identical JSON. */
  body?: string;
  /** Safe to repeat after a lost response. */
  idempotent: boolean;
  timeoutMs?: number;
  /** Top-level fields a success must carry. */
  expect: readonly string[];
};

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiRequestError('aborted', 'Request cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ApiRequestError('aborted', 'Request cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const DEFAULT_TIMEOUT_MS = 10_000;
/** Verification can take a while; the platform's request ceiling is 30 s. */
export const SUBMIT_TIMEOUT_MS = 25_000;

export type ApiClient = ReturnType<typeof createApiClient>;

export const createApiClient = (options: ApiClientOptions = {}) => {
  const base = options.base ?? '/api';
  const fetchImpl = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => performance.now());
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelay = options.baseDelayMs ?? 400;
  const maxDelay = options.maxDelayMs ?? 4_000;
  const maxRetryAfter = options.maxRetryAfterMs ?? 15_000;

  const once = async <T>(spec: RequestSpec, call: CallOptions): Promise<T> => {
    const outer = call.signal;
    if (outer?.aborted) throw new ApiRequestError('aborted', 'Request cancelled');
    const controller = new AbortController();
    let timedOut = false;
    let rejectDeadline: (error: Error) => void = () => undefined;
    const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
    const onAbort = (): void => {
      controller.abort();
      rejectDeadline(new ApiRequestError('aborted', 'Request cancelled'));
    };
    outer?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline(new ApiRequestError('timeout', 'The river server took too long to answer.'));
    }, call.timeoutMs ?? spec.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const transportFailure = (): ApiRequestError =>
      outer?.aborted
        ? new ApiRequestError('aborted', 'Request cancelled')
        : timedOut
          ? new ApiRequestError('timeout', 'The river server took too long to answer.')
          : new ApiRequestError('network', 'The river server could not be reached.');
    let status: number;
    let text: string;
    try {
      // Some embedded transports ignore AbortSignal, including while reading
      // a response body. A real deadline must settle the caller independently.
      const response = await Promise.race([deadline, (async () => {
        const response = await fetchImpl(`${base}${spec.path}`, {
          method: spec.method,
          ...(spec.body !== undefined ? { body: spec.body, headers: { 'Content-Type': 'application/json' } } : {}),
          signal: controller.signal,
          credentials: 'same-origin',
          cache: 'no-store',
        });
        return { status: response.status, text: await response.text() };
      })()]);
      status = response.status;
      text = response.text;
    } catch {
      throw transportFailure();
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiRequestError('bad-response', `Unexpected response (HTTP ${status}).`, status);
    }
    if (status < 200 || status > 299) {
      if (isApiError(data)) throw new ApiRequestError('api', data.message, status, data);
      throw new ApiRequestError('bad-response', `Unexpected error response (HTTP ${status}).`, status);
    }
    if (!isRecord(data) || spec.expect.some((key) => !(key in data))) {
      throw new ApiRequestError('bad-response', 'The server sent an incomplete answer.', status);
    }
    return data as T;
  };

  const shouldRetry = (error: ApiRequestError, spec: RequestSpec): boolean => {
    switch (error.kind) {
      case 'api':
        return error.api?.retryable === true;
      case 'network':
      case 'timeout':
        return spec.idempotent;
      case 'bad-response':
        return spec.idempotent && error.status >= 500;
      case 'aborted':
        return false;
    }
  };

  /** Exponential backoff with jitter, never shorter than the server's hint. */
  const delayFor = (error: ApiRequestError, attempt: number): number | null => {
    const hint = error.retryAfterMs;
    if (hint !== null && hint > maxRetryAfter) return null;
    const backoff = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1)) * (0.5 + random() * 0.5);
    return Math.ceil(Math.max(hint ?? 0, backoff));
  };

  const request = async <T>(spec: RequestSpec, call: CallOptions = {}): Promise<T> => {
    const attempts = Math.max(1, call.attempts ?? maxAttempts);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await once<T>(spec, call);
      } catch (thrown) {
        const error = thrown instanceof ApiRequestError ? thrown : new ApiRequestError('network', String(thrown));
        error.attempts = attempt;
        if (attempt >= attempts || !shouldRetry(error, spec)) throw error;
        const wait = delayFor(error, attempt);
        if (wait === null) throw error;
        if (call.deadline !== undefined && now() + wait > call.deadline) throw error;
        await sleep(wait, call.signal);
      }
    }
  };

  const json = (body: unknown): string => JSON.stringify(body);

  return {
    /** GET /api/bootstrap: post, manifest, server time, competition, player, features. */
    bootstrap: (call?: CallOptions) =>
      request<BootstrapResponse>(
        { method: 'GET', path: '/bootstrap', idempotent: true, expect: ['serverNow', 'nextDayAt', 'player', 'features'] },
        call
      ),

    /** POST /api/runs/start: ranked session for the current post (signed-in only). Not auto-repeated on a lost response. */
    startRun: (call?: CallOptions) =>
      request<RunStartResponse>(
        { method: 'POST', path: '/runs/start', body: json({}), idempotent: false, expect: ['runId', 'startAt', 'finishAt', 'submitBy'] },
        call
      ),

    /** POST /api/runs/abandon: abandons only the caller's own active run. */
    abandonRun: (runId: string, call?: CallOptions) =>
      request<AbandonResponse>(
        { method: 'POST', path: '/runs/abandon', body: json({ runId } satisfies AbandonRequest), idempotent: true, expect: ['runId', 'state'] },
        call
      ),

    /**
     * POST /api/runs/submit with the exact transcript. The body is serialized
     * once and resent byte-identically, so a retry after a lost response is
     * recognised by its input hash.
     */
    submitRun: (submission: RunSubmission, call?: CallOptions) =>
      request<VerifiedReceipt>(
        {
          method: 'POST',
          path: '/runs/submit',
          body: json({
            runId: submission.runId,
            contentHash: submission.contentHash,
            rulesVersion: submission.rulesVersion,
            frames: submission.frames.map(({ sample, direction, build }) => ({ sample, direction, build })),
          }),
          idempotent: true,
          timeoutMs: SUBMIT_TIMEOUT_MS,
          expect: ['runId', 'score', 'acceptedAt'],
        },
        call
      ),

    /** GET /api/runs/:runId: caller-only receipt or processing status. */
    runStatus: (runId: string, call?: CallOptions) =>
      request<RunStatusResponse>(
        { method: 'GET', path: `/runs/${encodeURIComponent(runId)}`, idempotent: true, expect: ['runId', 'state'] },
        call
      ),

    /** GET /api/leaderboard: one page of shared ranks for this post's day (or `day`, e.g. previousDay). */
    leaderboard: (query: { page?: number; day?: DayKey } = {}, call?: CallOptions) => {
      const params = new URLSearchParams();
      if (query.page !== undefined) params.set('page', String(query.page));
      if (query.day !== undefined) params.set('day', query.day);
      const qs = params.toString();
      return request<LeaderboardResponse>(
        { method: 'GET', path: `/leaderboard${qs ? `?${qs}` : ''}`, idempotent: true, expect: ['rows', 'page', 'pages'] },
        call
      );
    },

    /** GET /api/archive/:dayKey: one archived day's own frozen challenge, for practice only (C5, D-032). */
    archiveChallenge: (dayKey: DayKey, call?: CallOptions) =>
      request<ArchiveChallengeResponse>(
        { method: 'GET', path: `/archive/${encodeURIComponent(dayKey)}`, idempotent: true, expect: ['manifest', 'competition'] },
        call
      ),

    /** GET /api/archive: bounded past challenge summaries. */
    archive: (call?: CallOptions) =>
      request<ArchiveResponse>({ method: 'GET', path: '/archive', idempotent: true, expect: ['entries'] }, call),

    // ------------------------------------------------------------ live (C7, D-037)

    /** POST /api/live/join: the next round, or the caller's current one. Not repeated blindly (a lost join is recovered by joining again). */
    liveJoin: (call?: CallOptions) =>
      request<LiveJoinResponse>(
        { method: 'POST', path: '/live/join', body: json({}), idempotent: false, expect: ['matchId', 'slot', 'channel', 'startAt', 'players'] },
        call
      ),

    /** POST /api/live/leave: only before the round starts. */
    liveLeave: (matchId: string, call?: CallOptions) =>
      request<LiveLeaveResponse>(
        { method: 'POST', path: '/live/leave', body: json({ matchId } satisfies LiveLeaveRequest), idempotent: true, expect: ['matchId', 'left'] },
        call
      ),

    /** POST /api/live/inputs: one batch of our samples; safe to resend (the server keeps the first value). */
    liveInputs: (batch: LiveInputBatch, call?: CallOptions) =>
      request<LiveInputAck>(
        { method: 'POST', path: '/live/inputs', body: json(batch), idempotent: true, timeoutMs: 2_000, expect: ['accepted', 'late'] },
        call
      ),

    /** GET /api/live/match/:matchId?since=N: phase, roster and every slot's inputs from sample N. */
    liveMatch: (matchId: string, since = 0, call?: CallOptions) =>
      request<LiveMatchSnapshot>(
        {
          method: 'GET',
          path: `/live/match/${encodeURIComponent(matchId)}?since=${Math.max(0, Math.floor(since))}`,
          idempotent: true,
          timeoutMs: 4_000,
          expect: ['phase', 'players', 'inputs', 'confirmedThrough'],
        },
        call
      ),

    /** POST /api/live/result: the server's replay of the match (computed once, after resultAt). */
    liveResult: (matchId: string, call?: CallOptions) =>
      request<LiveResultResponse>(
        { method: 'POST', path: '/live/result', body: json({ matchId }), idempotent: true, expect: ['matchId', 'standings'] },
        call
      ),

    /** POST /api/share: posts the player's verified daily result directly as a thread comment. */
    share: (challengeId: string, dayKey: DayKey, call?: CallOptions) =>
      request<{ posted: boolean }>(
        { method: 'POST', path: '/share', body: json({ challengeId, dayKey }), idempotent: false, expect: ['posted'] },
        call
      ),

    /** POST /api/profile/delete after explicit confirmation in the UI. */
    deleteProfile: (call?: CallOptions) =>
      request<ProfileDeleteResponse>(
        { method: 'POST', path: '/profile/delete', body: json({ confirm: 'DELETE' } satisfies ProfileDeleteRequest), idempotent: false, expect: ['deleted'] },
        call
      ),
  };
};
