import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { defaultLiveEngine, type LiveScorer } from '../services/live-engine.ts';
import { joinLive, leaveLive, liveResult, liveSnapshot, submitLiveInputs } from '../services/live.ts';
import { handle, parseJson, readBody, requireLivePlayer } from './http.ts';

/**
 * Live matches (contract C7, D-037): POST /api/live/join, /leave, /inputs,
 * /result and GET /api/live/match/:matchId. Identity, day and slot come only
 * from trusted context and stored records; bodies are capped and exact.
 * A logged-out guest with a trusted loid plays too, unranked (D-046).
 * `engine` scores results; it defaults to the shared live engine binding.
 */

const SMALL_BODY_BYTES = 256;
/** Twenty samples with builds and keys fit well inside this. */
const INPUT_BODY_BYTES = 2_048;

export const createLiveRoutes = (deps: Deps, engine: LiveScorer = defaultLiveEngine): Hono => {
  const app = new Hono();

  // The body ({}) is ignored: nothing in it can choose the day, room or slot.
  app.post(
    '/api/live/join',
    handle(async (c) => c.json(await joinLive(deps)))
  );

  app.post(
    '/api/live/leave',
    handle(async (c) => {
      requireLivePlayer(deps);
      return c.json(await leaveLive(deps, parseJson(await readBody(c, SMALL_BODY_BYTES))));
    })
  );

  app.post(
    '/api/live/inputs',
    handle(async (c) => {
      requireLivePlayer(deps);
      return c.json(await submitLiveInputs(deps, parseJson(await readBody(c, INPUT_BODY_BYTES))));
    })
  );

  app.get(
    '/api/live/match/:matchId',
    handle(async (c) => {
      c.header('cache-control', 'no-store');
      return c.json(await liveSnapshot(deps, c.req.param('matchId') ?? '', c.req.query('since')));
    })
  );

  app.post(
    '/api/live/result',
    handle(async (c) => {
      requireLivePlayer(deps);
      return c.json(await liveResult(deps, engine, parseJson(await readBody(c, SMALL_BODY_BYTES))));
    })
  );

  return app;
};
