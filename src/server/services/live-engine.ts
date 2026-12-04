import type { LiveEngineApi } from '../../shared/contracts/live.ts';

/**
 * The live engine the server scores matches with (C7 LiveEngineApi). Only
 * replayLiveMatch is needed: the server replays every slot's stored inputs
 * after the match and trusts nothing else.
 *
 * Until the shared multi-beaver engine (src/shared/game/live) merges, the
 * default engine refuses to score, so results answer CHALLENGE_UNAVAILABLE
 * and nothing is ranked from a made-up simulation. Switching to the real
 * engine is this one binding:
 *
 *   import { replayLiveMatch } from '../../shared/game/live/index.ts';
 *   export const defaultLiveEngine: LiveScorer = { replayLiveMatch };
 */
export type LiveScorer = Pick<LiveEngineApi, 'replayLiveMatch'>;

export const pendingLiveEngine: LiveScorer = {
  replayLiveMatch: () => ({ ok: false, reason: 'VERSION_MISMATCH', message: 'The live engine is not available yet.' }),
};

export const defaultLiveEngine: LiveScorer = pendingLiveEngine;
