import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { buildBootstrap } from '../services/bootstrap.ts';
import { abandonRun, startRun } from '../services/session.ts';
import { handle, parseJson, readBody, requireUser } from './http.ts';

/**
 * Owner: A30. GET /api/bootstrap, POST /api/runs/start, POST /api/runs/abandon.
 * Registered by src/server/app.ts. Identity, post and challenge come only
 * from trusted context: start reads no request body at all, and abandon
 * accepts exactly `{ runId }`.
 */

/** `{ "runId": "<64 chars>" }` fits comfortably. */
const ABANDON_MAX_BYTES = 512;

export const createSessionRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.get(
    '/api/bootstrap',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await buildBootstrap(deps));
    })
  );

  app.post(
    '/api/runs/start',
    handle(async (c) => c.json(await startRun(deps)))
  );

  app.post(
    '/api/runs/abandon',
    handle(async (c) => {
      requireUser(deps);
      const body = parseJson(await readBody(c, ABANDON_MAX_BYTES));
      return c.json(await abandonRun(deps, body));
    })
  );

  return app;
};
