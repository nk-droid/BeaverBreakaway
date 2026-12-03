import { Hono } from 'hono';
import { MAX_SUBMISSION_BYTES } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { runStatusForCaller, submitRun } from '../services/verify.ts';
import { handle, readBody, requireUser } from './http.ts';

/**
 * Owner: A31. POST /api/runs/submit, GET /api/runs/:runId.
 * Registered by src/server/app.ts. The submission body is capped at
 * MAX_SUBMISSION_BYTES before parsing; identity comes only from context.
 */
export const createSubmitRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.post(
    '/api/runs/submit',
    handle(async (c) => {
      requireUser(deps);
      return c.json(await submitRun(deps, await readBody(c, MAX_SUBMISSION_BYTES)));
    })
  );

  app.get(
    '/api/runs/:runId',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await runStatusForCaller(deps, c.req.param('runId') ?? ''));
    })
  );

  return app;
};
