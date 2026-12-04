import type { Game, GameEvent } from '../../shared/contracts/engine.ts';
import { buildTarget } from '../../shared/game/index.ts';
import type { BuildHint } from '../input/controller.ts';
import type { HudState, HudToast } from '../shell/session.ts';

/** Pure mappings from engine state to what the HUD and build button say. */

/** Show the return-home warning in the last seconds while logs are still carried. */
export const RETURN_HOME_MS = 10_000;

export const hudStateOf = (game: Game, timeLeftMs: number): HudState => {
  const carried = game.state.carried.length;
  return {
    score: game.state.score,
    carried,
    capacity: game.context.rules.carryLimit,
    timeLeftMs,
    returnHome: carried > 0 && timeLeftMs > 0 && timeLeftMs <= RETURN_HOME_MS,
  };
};

/**
 * The contextual build button. It reads the engine's own `buildTarget`, so
 * it can lag a tick behind a pickup made on the press tick (D-021).
 */
export const buildHintOf = (game: Game): BuildHint => {
  if (game.state.finished) return { kind: 'none' };
  if (game.state.construction !== null) return { kind: 'building' };
  const target = buildTarget(game);
  if (target === null) return { kind: 'none' };
  if (target.affordable) return { kind: 'ready', cost: target.cost };
  return { kind: 'short', cost: target.cost, need: target.cost - game.state.carried.length };
};

export const sameHint = (a: BuildHint, b: BuildHint): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Short, plain reasons for a failed build press (GAMEPLAY "Building bridges" 8). */
export const buildFailText = (event: Extract<GameEvent, { type: 'buildFail' }>): string =>
  event.reason === 'MOVE_CLOSER'
    ? 'Move closer to a bridge marker'
    : `Need ${event.need} more ${event.need === 1 ? 'log' : 'logs'} to build`;

/** The in-world label for a failed build press: two or three words over the beaver. */
export const buildFailShort = (event: Extract<GameEvent, { type: 'buildFail' }>): string =>
  event.reason === 'MOVE_CLOSER' ? 'Move closer' : `Need ${event.need} more`;

/**
 * What the toast over the field shows for a moment (an icon and a word or
 * two); null when the scene already shows it in the world (a deposit's +N).
 */
export const toastFor = (event: GameEvent): HudToast | null => {
  switch (event.type) {
    case 'capacityReached':
      return { icon: 'lodge', text: 'Full! Bank it' };
    case 'buildStart':
      return { icon: 'hammer', text: `−${event.cost}` };
    case 'bridgeOpen':
      return { icon: 'bridge', text: 'Open!' };
    case 'buildFail':
      return event.reason === 'MOVE_CLOSER' ? { icon: 'bridge', text: 'Get closer' } : { icon: 'log', text: `Need ${event.need} more` };
    default:
      return null;
  }
};

/** Screen-reader text for gameplay moments worth announcing. */
export const announcementFor = (event: GameEvent): string | null => {
  switch (event.type) {
    case 'deposit':
      return `Banked ${event.count} ${event.count === 1 ? 'log' : 'logs'}. Score ${event.score}.`;
    case 'capacityReached':
      return 'Train full: bank at the lodge';
    case 'buildStart':
      return `Building a bridge for ${event.cost} logs`;
    case 'bridgeOpen':
      return 'Bridge open!';
    case 'buildFail':
      return buildFailText(event);
    default:
      return null;
  }
};
