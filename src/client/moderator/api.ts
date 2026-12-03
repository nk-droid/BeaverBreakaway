import {
  isApiError,
  type ContentView,
  type ErrorCode,
  type ModApproveResponse,
  type ModBundledImportResponse,
  type ModExcludeResponse,
  type ModImportResponse,
  type ModPrepareRequest,
  type ModPrepareResponse,
  type ModPublishResponse,
  type ModRankingsResponse,
  type ModSettingsRequest,
  type ModSettingsResponse,
  type ModStatus,
  type ModVoidResponse,
} from '../../shared/contracts/api.ts';
import type { DayKey } from '../../shared/contracts/time.ts';

/**
 * The moderator routes. Nothing here carries authority: the server checks
 * moderator status with Reddit on every request. Mutations are never
 * retried automatically (a moderator decides after seeing the outcome).
 */

export class ModRequestError extends Error {
  readonly code: ErrorCode | null;
  readonly status: number;
  constructor(message: string, code: ErrorCode | null, status: number) {
    super(message);
    this.name = 'ModRequestError';
    this.code = code;
    this.status = status;
  }
}

const TIMEOUT_MS = 30_000;

const request = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      signal: controller.signal,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new ModRequestError('No answer from the game service. Check your connection and refresh.', null, 0);
  } finally {
    clearTimeout(timer);
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new ModRequestError(`Unexpected response (${response.status}).`, null, response.status);
  }
  if (!response.ok) {
    if (isApiError(json)) throw new ModRequestError(json.message, json.code, response.status);
    throw new ModRequestError(`Request failed (${response.status}).`, null, response.status);
  }
  return json as T;
};

export const modApi = {
  status: () => request<ModStatus>('GET', '/api/mod/status'),
  content: (hash: string) => request<ContentView>('GET', `/api/mod/content/${encodeURIComponent(hash)}`),
  rankings: (day: DayKey, page = 1) =>
    request<ModRankingsResponse>('GET', `/api/mod/leaderboard?day=${encodeURIComponent(day)}&page=${page}`),
  importManifest: (manifest: unknown) => request<ModImportResponse>('POST', '/api/mod/challenges/import', { manifest }),
  importBundled: () => request<ModBundledImportResponse>('POST', '/api/mod/challenges/import-bundled', {}),
  prepare: (body: ModPrepareRequest = {}) => request<ModPrepareResponse>('POST', '/api/mod/challenges/prepare', body),
  approve: (dayKey: DayKey, contentHash: string) =>
    request<ModApproveResponse>('POST', '/api/mod/challenges/approve', { dayKey, contentHash }),
  ensure: (dayKey: DayKey) => request<ModPublishResponse>('POST', '/api/mod/daily/ensure', { dayKey }),
  reconcile: (dayKey: DayKey, action: 'reconcile' | 'adopt' | 'retry-create', postId?: string) =>
    request<ModPublishResponse>('POST', '/api/mod/daily/reconcile', { dayKey, action, ...(postId ? { postId } : {}) }),
  voidDay: (dayKey: DayKey, reason: string) => request<ModVoidResponse>('POST', '/api/mod/daily/void', { dayKey, reason }),
  moderate: (dayKey: DayKey, userId: string, reason: string, restore: boolean) =>
    request<ModExcludeResponse>('POST', '/api/mod/leaderboard/exclude', { dayKey, userId, reason, restore }),
  settings: (change: ModSettingsRequest) => request<ModSettingsResponse>('POST', '/api/mod/settings', change),
};

export type ModApi = typeof modApi;
