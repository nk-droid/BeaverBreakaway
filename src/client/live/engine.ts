import type { LiveEngineApi, LiveGame } from '../../shared/contracts/live.ts';
import { cloneLiveGame, createLiveGame, hashLiveState, replayLiveMatch, stepLiveGame } from '../../shared/game/live/index.ts';

export { liveBuildTarget, type LiveBuildTarget } from '../../shared/game/live/index.ts';

/**
 * The client's single import point for the bb-live-1 engine (C7, D-040),
 * shared with the server: the rollback simulation and every runtime use
 * this, so the client predicts with exactly the rules the server scores.
 */
export type LiveEngine = LiveEngineApi & { cloneLiveGame(game: LiveGame): LiveGame };

export const liveEngine: LiveEngine = { createLiveGame, stepLiveGame, replayLiveMatch, hashLiveState, cloneLiveGame };
