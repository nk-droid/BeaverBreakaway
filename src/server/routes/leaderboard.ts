import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { parseLeaderboardQuery, readLeaderboard } from '../services/ranking.ts';
import { handle } from './http.ts';

/**
 * Owner: A31. GET /api/leaderboard?page=N&day=YYYY-MM-DD (D-025).
 * Registered by src/server/app.ts. The day defaults to the trusted post's
 * own day; an earlier frozen day may be named for read-only history.
 */
export const createLeaderboardRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.get(
    '/api/leaderboard',
    handle(async (c) => {
      const query = parseLeaderboardQuery(c.req.query('page'), c.req.query('day'));
      c.header('cache-control', 'no-store');
      return c.json(await readLeaderboard(deps, query));
    })
  );

  return app;
};
