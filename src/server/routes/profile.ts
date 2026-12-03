import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { readArchive } from '../services/archive.ts';
import { handle } from './http.ts';

/**
 * Owner: A60 (server half). GET /api/archive, POST /api/profile/delete.
 * Registered by src/server/app.ts. Identity comes only from context.
 */
export const createProfileRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.get(
    '/api/archive',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await readArchive(deps));
    })
  );

  return app;
};
