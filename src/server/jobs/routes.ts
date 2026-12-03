import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';

/**
 * Owner: A50. /internal/scheduler/*, /internal/triggers/*, /internal/menu/* (publishing, watchdog, cleanup, lifecycle).
 * Registered by src/server/app.ts; the owner fills in this router and must
 * not edit app.ts. Until then it serves nothing.
 */
export const createJobRoutes = (_deps: Deps): Hono => new Hono();
