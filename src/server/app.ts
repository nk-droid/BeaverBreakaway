import { Hono } from 'hono';
import type { Deps } from '../shared/contracts/platform.ts';
import { createJobRoutes } from './jobs/routes.ts';
import { createLeaderboardRoutes } from './routes/leaderboard.ts';
import { createLiveRoutes } from './routes/live.ts';
import { createModRoutes } from './routes/mod.ts';
import { createProfileRoutes } from './routes/profile.ts';
import { createSessionRoutes } from './routes/session.ts';
import { createShareRoutes } from './routes/share.ts';
import { createSubmitRoutes } from './routes/submit.ts';

/**
 * Coordinator-owned route registry. Each work order owns one router module
 * and registers nothing here itself. Routers define full paths
 * (/api/..., /internal/...), so they all mount at the root.
 */
export type RouteModule = (deps: Deps) => Hono;

export const ROUTE_MODULES: readonly RouteModule[] = [
  createSessionRoutes, // A30
  createSubmitRoutes, // A31
  createLeaderboardRoutes, // A31
  createProfileRoutes, // A60
  createModRoutes, // A70
  createJobRoutes, // A50
  createLiveRoutes, // A31 live matches (C7)
  createShareRoutes, // direct thread comments
];

export const createApp = (deps: Deps, extra: readonly RouteModule[] = []): Hono => {
  const app = new Hono();
  for (const module of [...ROUTE_MODULES, ...extra]) app.route('/', module(deps));
  return app;
};
