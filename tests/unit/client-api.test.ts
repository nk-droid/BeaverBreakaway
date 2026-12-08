import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiRequestError, createApiClient, type ApiClientOptions } from '../../src/client/shell/api.ts';
import { ERROR_STATUS, idleFrames, type ApiError, type ErrorCode, type RunSubmission } from '../../src/shared/contracts/api.ts';

type Call = { url: string; method: string; body: string | null };
type Reply = Response | Error | 'hang';

const envelope = (code: ErrorCode, retryable: boolean, retryAfterMs?: number): Response => {
  const body: ApiError = { code, message: `${code} happened`, retryable, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  return new Response(JSON.stringify(body), { status: ERROR_STATUS[code], headers: { 'content-type': 'application/json' } });
};
const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

const BOOT = { serverNow: '2026-12-04T10:00:00.000Z', nextDayAt: '2026-12-05T00:00:00.000Z', player: {}, features: {} };
const RECEIPT = { runId: 'r'.repeat(20), score: 7, acceptedAt: '2026-12-04T10:01:05.000Z' };

const harness = (replies: Reply[], extra: ApiClientOptions = {}) => {
  const calls: Call[] = [];
  const waits: number[] = [];
  let clock = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : null });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('no reply queued');
    if (reply === 'hang') {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    if (reply instanceof Error) throw reply;
    return reply;
  }) as typeof globalThis.fetch;
  const api = createApiClient({
    fetch,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    random: () => 0,
    now: () => clock,
    ...extra,
  });
  return { api, calls, waits };
};

const failure = async (promise: Promise<unknown>): Promise<ApiRequestError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiRequestError, `expected ApiRequestError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the request to fail');
};

const SUBMISSION: RunSubmission = {
  runId: 'run00000000000000000001',
  contentHash: 'a'.repeat(64),
  rulesVersion: 'bb-rules-1',
  frames: idleFrames(),
};

describe('api client', () => {
  it('calls relative /api paths and returns the typed body', async () => {
    const { api, calls } = harness([ok(BOOT), ok({ runId: 'x', state: 'ISSUED' }), ok({ rows: [], page: 2, pages: 3 })]);
    const boot = await api.bootstrap();
    assert.equal(boot.nextDayAt, BOOT.nextDayAt);
    await api.runStatus('a b/c');
    await api.leaderboard({ page: 2, day: '2026-12-03' });
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET /api/bootstrap', 'GET /api/runs/a%20b%2Fc', 'GET /api/leaderboard?page=2&day=2026-12-03']
    );
  });

  it('parses the error envelope and does not retry a non-retryable code', async () => {
    for (const code of ['AUTH_REQUIRED', 'DAILY_CLOSED', 'RUN_EXPIRED', 'INPUT_INVALID', 'CHALLENGE_UNAVAILABLE'] as ErrorCode[]) {
      const { api, calls } = harness([envelope(code, false), ok(BOOT)]);
      const error = await failure(api.bootstrap());
      assert.equal(error.kind, 'api');
      assert.equal(error.code, code);
      assert.equal(error.status, ERROR_STATUS[code]);
      assert.equal(error.retryable, false);
      assert.equal(error.message, `${code} happened`);
      assert.equal(calls.length, 1, `${code} was retried`);
    }
  });

  it('retries retryable codes with exponential backoff', async () => {
    const { api, calls, waits } = harness([envelope('STORAGE_UNAVAILABLE', true), envelope('VERIFICATION_BUSY', true), ok(BOOT)]);
    await api.bootstrap();
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [200, 400], 'base 400 ms doubling, jitter floor at random()=0');
  });

  it('honours retryAfterMs as the minimum wait', async () => {
    const { api, waits } = harness([envelope('RUN_TOO_EARLY', true, 1500), ok(RECEIPT)]);
    const receipt = await api.submitRun(SUBMISSION);
    assert.equal(receipt.score, 7);
    assert.deepEqual(waits, [1500]);
  });

  it('surfaces a retry hint longer than it is willing to wait', async () => {
    const { api, calls } = harness([envelope('RATE_LIMITED', true, 120_000), ok(BOOT)]);
    const error = await failure(api.bootstrap());
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.retryAfterMs, 120_000);
    assert.equal(calls.length, 1);
  });

  it('stops after the attempt budget with the last error', async () => {
    const { api, calls } = harness([
      envelope('STORAGE_UNAVAILABLE', true),
      envelope('STORAGE_UNAVAILABLE', true),
      envelope('STORAGE_UNAVAILABLE', true),
      ok(BOOT),
    ]);
    const error = await failure(api.bootstrap());
    assert.equal(error.attempts, 3);
    assert.equal(calls.length, 3);
    const single = harness([envelope('STORAGE_UNAVAILABLE', true), ok(BOOT)]);
    await failure(single.api.bootstrap({ attempts: 1 }));
    assert.equal(single.calls.length, 1);
  });

  it('does not start a retry past the call deadline', async () => {
    const { api, calls } = harness([envelope('VERIFICATION_BUSY', true, 5_000), ok(RECEIPT)]);
    const error = await failure(api.submitRun(SUBMISSION, { deadline: 3_000 }));
    assert.equal(error.code, 'VERIFICATION_BUSY');
    assert.equal(calls.length, 1);
  });

  it('repeats lost responses only for requests that are safe to repeat', async () => {
    const get = harness([new TypeError('Failed to fetch'), ok(BOOT)]);
    await get.api.bootstrap();
    assert.equal(get.calls.length, 2);

    const start = harness([new TypeError('Failed to fetch'), ok({ runId: 'x' })]);
    const error = await failure(start.api.startRun());
    assert.equal(error.kind, 'network');
    assert.equal(error.retryable, true, 'the caller may recover via bootstrap');
    assert.equal(start.calls.length, 1, 'a lost start is never blindly repeated');

    const startBusy = harness([envelope('STORAGE_UNAVAILABLE', true), ok({ runId: 'r', startAt: '', finishAt: '', submitBy: '' })]);
    await startBusy.api.startRun();
    assert.equal(startBusy.calls.length, 2, 'a server-declared retryable start is retried');

    const del = harness([new TypeError('Failed to fetch'), ok({ deleted: true })]);
    await failure(del.api.deleteProfile());
    assert.equal(del.calls.length, 1);
  });

  it('resends a submission byte-identically after a lost response', async () => {
    const withExtras = { ...SUBMISSION, frames: SUBMISSION.frames.map((f) => ({ ...f, debug: 1 })) } as RunSubmission;
    const { api, calls } = harness([new TypeError('Failed to fetch'), new Response('<html>502</html>', { status: 502 }), ok(RECEIPT)]);
    await api.submitRun(withExtras);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.body, calls[1]?.body);
    assert.equal(calls[1]?.body, calls[2]?.body);
    const sent = JSON.parse(calls[0]?.body ?? '{}') as RunSubmission;
    assert.deepEqual(Object.keys(sent).sort(), ['contentHash', 'frames', 'rulesVersion', 'runId']);
    assert.equal(sent.frames.length, 600);
    assert.deepEqual(Object.keys(sent.frames[0] ?? {}).sort(), ['build', 'direction', 'sample'], 'only contract fields are sent');
  });

  it('bounds a WebView transport that ignores AbortSignal, including a stalled response body', async () => {
    for (const bodyHangs of [false, true]) {
      let aborted = false;
      const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; });
        if (bodyHangs) return { status: 200, text: () => new Promise<string>(() => undefined) } as Response;
        return new Promise<Response>(() => undefined);
      }) as typeof globalThis.fetch;
      const api = createApiClient({ fetch, timeoutMs: 15, maxAttempts: 1 });
      const start = performance.now();
      const error = await failure(api.bootstrap());
      assert.equal(error.kind, 'timeout');
      assert.equal(aborted, true);
      assert.ok(performance.now() - start < 1000, 'the caller settles independently of the stuck transport');
    }
  });

  it('times out a hung attempt', async () => {
    const { api, calls } = harness(['hang', 'hang'], { timeoutMs: 15 });
    const error = await failure(api.bootstrap({ attempts: 2 }));
    assert.equal(error.kind, 'timeout');
    assert.equal(calls.length, 2, 'a timed-out GET is retried');
  });

  it('treats non-envelope bodies as bad responses', async () => {
    const proxy = harness([new Response('<html>bad gateway</html>', { status: 502 }), ok(BOOT)]);
    await proxy.api.bootstrap();
    assert.equal(proxy.calls.length, 2, 'a 5xx proxy page is retried for a GET');

    const garbled = harness([new Response('{"serverNow":', { status: 200 }), ok(BOOT)]);
    const error = await failure(garbled.api.bootstrap());
    assert.equal(error.kind, 'bad-response');
    assert.equal(garbled.calls.length, 1);

    const incomplete = harness([ok({ serverNow: 'x' })]);
    assert.equal((await failure(incomplete.api.bootstrap())).kind, 'bad-response');

    const unknownCode = harness([new Response(JSON.stringify({ code: 'NOPE', message: 'x', retryable: true }), { status: 400 })]);
    const odd = await failure(unknownCode.api.bootstrap());
    assert.equal(odd.kind, 'bad-response');
    assert.equal(odd.retryable, false);
  });

  it('stops immediately when the caller aborts', async () => {
    const controller = new AbortController();
    const { api, calls } = harness(['hang', ok(BOOT)], { timeoutMs: 5_000 });
    const pending = api.bootstrap({ signal: controller.signal });
    controller.abort();
    const error = await failure(pending);
    assert.equal(error.kind, 'aborted');
    assert.equal(error.retryable, false);
    assert.equal(calls.length, 1);
  });

  it('sends the documented bodies', async () => {
    const { api, calls } = harness([
      ok({ runId: 'r', startAt: 'a', finishAt: 'b', submitBy: 'c' }),
      ok({ runId: 'r', state: 'ABANDONED' }),
      ok({ deleted: true, pendingCleanup: false }),
      ok({ entries: [] }),
    ]);
    await api.startRun();
    await api.abandonRun('run-1');
    await api.deleteProfile();
    await api.archive();
    assert.deepEqual(
      calls.map((c) => [c.method, c.url, c.body]),
      [
        ['POST', '/api/runs/start', '{}'],
        ['POST', '/api/runs/abandon', '{"runId":"run-1"}'],
        ['POST', '/api/profile/delete', '{"confirm":"DELETE"}'],
        ['GET', '/api/archive', null],
      ]
    );
  });
});
