import type { LiveEngineApi } from '../../shared/contracts/live.ts';
import { replayLiveMatch } from '../../shared/game/live/index.ts';

/**
 * The live engine the server scores matches with (C7 LiveEngineApi): the
 * shared bb-live-1 multi-beaver engine, the same code every client runs.
 * Only replayLiveMatch is needed: after the match the server replays every
 * slot's stored inputs and trusts nothing else. Tests may inject another
 * scorer through createLiveRoutes and runWatchdog.
 */
export type LiveScorer = Pick<LiveEngineApi, 'replayLiveMatch'>;

export const defaultLiveEngine: LiveScorer = { replayLiveMatch };
