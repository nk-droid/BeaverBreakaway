import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';

/**
 * Owner: A70. /api/mod/* (status, import, approve, ensure, reconcile, void, exclude, settings).
 * Registered by src/server/app.ts; the owner fills in this router and must
 * not edit app.ts. Until then it serves nothing.
 */
export const createModRoutes = (_deps: Deps): Hono => new Hono();
