import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ERROR_STATUS, type ApiError, type ErrorCode } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { guestSeatId } from '../storage/live.ts';

/**
 * The one error envelope and the identity guards every route uses.
 * Identity and roles come only from trusted platform context; nothing here
 * reads a user ID, role or moderator flag from a request.
 */

const RETRYABLE: ReadonlySet<ErrorCode> = new Set([
  'VERIFICATION_BUSY',
  'RATE_LIMITED',
  'STORAGE_UNAVAILABLE',
  'RUN_TOO_EARLY',
]);

export class ApiFailure extends Error {
  readonly error: ApiError;
  constructor(code: ErrorCode, message: string, retryAfterMs?: number) {
    super(message);
    this.error = {
      code,
      message,
      retryable: RETRYABLE.has(code),
      ...(retryAfterMs !== undefined ? { retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) } : {}),
    };
  }
}

export const fail = (code: ErrorCode, message: string, retryAfterMs?: number): never => {
  throw new ApiFailure(code, message, retryAfterMs);
};

export const sendError = (c: Context, error: ApiError): Response =>
  c.json(error, ERROR_STATUS[error.code] as ContentfulStatusCode);

/** Maps thrown failures to the envelope; unknown errors become STORAGE_UNAVAILABLE. */
export const toApiError = (error: unknown): ApiError =>
  error instanceof ApiFailure
    ? error.error
    : { code: 'STORAGE_UNAVAILABLE', message: 'The game service is unavailable. Try again.', retryable: true };

/** Reads a JSON body with a byte cap before parsing. Returns the raw text for exact hashing. */
export const readBody = async (c: Context, maxBytes: number): Promise<string> => {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > maxBytes) fail('INPUT_INVALID', 'Request is too large');
  const text = await c.req.text();
  if (text.length > maxBytes) fail('INPUT_INVALID', 'Request is too large');
  return text;
};

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return fail('INPUT_INVALID', 'Request is not valid JSON');
  }
};

/** The signed-in caller, or AUTH_REQUIRED. */
export const requireUser = (deps: Deps): { userId: string; username: string | undefined } => {
  const { userId, username } = deps.context();
  if (!userId) return fail('AUTH_REQUIRED', 'Sign in to Reddit to play ranked');
  return { userId, username };
};

/** A live player: a signed-in user, or a logged-out guest known only by a hash of the trusted loid (D-046). */
export type LivePlayer =
  | { guest: false; seatId: string; userId: string; username: string | undefined }
  | { guest: true; seatId: string; userId: undefined; username: undefined };

const guestSeat = (loid: unknown): string | undefined =>
  typeof loid === 'string' && loid.length > 0 && loid.length <= 256 ? guestSeatId(loid) : undefined;

/**
 * Live races only (D-046): the signed-in caller, else a logged-out guest
 * whose seat ID is a hash of the platform's loid, else AUTH_REQUIRED. The
 * loid comes from trusted context, never from a request, and is never kept.
 */
export const requireLivePlayer = (deps: Deps): LivePlayer => {
  const { userId, username, loid } = deps.context();
  if (userId) return { guest: false, seatId: userId, userId, username };
  const seatId = guestSeat(loid);
  if (seatId) return { guest: true, seatId, userId: undefined, username: undefined };
  return fail('AUTH_REQUIRED', 'Sign in to Reddit to play ranked');
};

/** The caller's live seat ID if any (read-only views never fail for its absence). */
export const liveSeatOf = (deps: Deps): string | undefined => {
  const { userId, loid } = deps.context();
  return userId || guestSeat(loid);
};

/** Server-side moderator check on every privileged handler. */
export const requireModerator = async (deps: Deps): Promise<{ userId: string; username: string | undefined }> => {
  const user = requireUser(deps);
  if (!(await deps.reddit.isModerator(user.userId))) fail('MOD_REQUIRED', 'Moderators only');
  return user;
};

/** Wraps a handler so ApiFailure and unexpected errors produce the envelope. */
export const handle =
  (fn: (c: Context) => Promise<Response>) =>
  async (c: Context): Promise<Response> => {
    try {
      return await fn(c);
    } catch (error) {
      return sendError(c, toApiError(error));
    }
  };
