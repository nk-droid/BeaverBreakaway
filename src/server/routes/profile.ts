import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { readArchive, readArchivedChallenge } from '../services/archive.ts';
import { deleteProfile } from '../services/profile.ts';
import { handle, parseJson, readBody, requireUser } from './http.ts';

/**
 * Owner: A60 (server half). GET /api/archive, GET /api/archive/:dayKey,
 * POST /api/profile/delete.
 * Registered by src/server/app.ts. Identity comes only from context.
 */

/** `{ "confirm": "DELETE" }` fits comfortably. */
const DELETE_MAX_BYTES = 256;

export const createProfileRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.get(
    '/api/archive',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await readArchive(deps));
    })
  );

  app.get(
    '/api/archive/:dayKey',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await readArchivedChallenge(deps, c.req.param('dayKey') ?? ''));
    })
  );

  app.post(
    '/api/profile/delete',
    handle(async (c) => {
      requireUser(deps);
      const body = parseJson(await readBody(c, DELETE_MAX_BYTES));
      return c.json(await deleteProfile(deps, body));
    })
  );

  return app;
};
