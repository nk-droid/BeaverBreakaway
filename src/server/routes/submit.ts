import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';

/**
 * Owner: A31. POST /api/runs/submit, GET /api/runs/:runId.
 * Registered by src/server/app.ts; the owner fills in this router and must
 * not edit app.ts. Until then it serves nothing.
 */
export const createSubmitRoutes = (_deps: Deps): Hono => new Hono();
