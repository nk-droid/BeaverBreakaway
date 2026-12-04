/**
 * The bb-live-1 multi-beaver engine (contract C7, D-037): exactly the
 * LiveEngineApi, plus checkLiveInvariants for tests and debug builds,
 * cloneLiveGame for client rollback snapshots and liveBuildTarget for the
 * HUD's contextual bridge (the same rules as a build press).
 */
export {
  cloneLiveGame,
  createLiveGame,
  hashLiveState,
  liveBuildTarget,
  replayLiveMatch,
  stepLiveGame,
  type LiveBuildTarget,
} from './engine.ts';
export { checkLiveInvariants } from './invariants.ts';
