import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';

/**
 * Owner: A60. GET /api/archive, POST /api/profile/delete.
 * Registered by src/server/app.ts; the owner fills in this router and must
 * not edit app.ts. Until then it serves nothing.
 */
export const createProfileRoutes = (_deps: Deps): Hono => new Hono();
