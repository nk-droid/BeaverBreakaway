/**
 * The shared deterministic engine (work order A10), implementing the frozen
 * EngineApi of src/shared/contracts/engine.ts for bb-rules-1. Used unchanged
 * by the client renderer, the server verifier and content scripts.
 *
 * Beyond the EngineApi it exports cloneGame, the checkInvariants test and
 * debug helper, and buildTarget for the HUD's contextual bridge preview.
 */
export {
  buildTarget,
  cloneGame,
  createGame,
  hashGameState,
  replayRun,
  stepGame,
  summarizeRun,
  type BuildTarget,
} from './engine.ts';
export { checkInvariants } from './invariants.ts';
