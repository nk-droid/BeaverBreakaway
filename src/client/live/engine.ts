import type { LiveEngineApi, LiveGame } from '../../shared/contracts/live.ts';
import { cloneLiveGame, stubEngine } from './stub-engine.ts';

/**
 * The client's single import point for the bb-live-1 engine. It is the
 * stand-in (`./stub-engine.ts`) until the engine lane's
 * `src/shared/game/live` lands; then only this file changes.
 */
export type LiveEngine = LiveEngineApi & { cloneLiveGame(game: LiveGame): LiveGame };

export const liveEngine: LiveEngine = { ...stubEngine, cloneLiveGame };
