import { serve } from '@hono/node-server';
import { createServer, getServerPort } from '@devvit/web/server';
import { createApp } from './app.ts';
import { devvitDeps } from './platform/devvit.ts';
import { createProbeRoutes } from './spike/probe.ts';

serve({
  fetch: createApp(devvitDeps, [createProbeRoutes]).fetch,
  createServer,
  port: getServerPort(),
});
