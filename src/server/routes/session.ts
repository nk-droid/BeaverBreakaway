import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';

/**
 * Owner: A30. GET /api/bootstrap, POST /api/runs/start, POST /api/runs/abandon.
 * Registered by src/server/app.ts; the owner fills in this router and must
 * not edit app.ts. Until then it serves nothing.
 */
export const createSessionRoutes = (_deps: Deps): Hono => new Hono();
