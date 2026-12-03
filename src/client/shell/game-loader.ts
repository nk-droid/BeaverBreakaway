import type { GameModule } from './session.ts';

/**
 * Loads the game module (A21) lazily, so the launch screens never wait
 * for Phaser: the chunk downloads during Starting, before the countdown.
 */
export const loadGameModule = async (): Promise<GameModule> => (await import('../game/index.ts')).gameModule;
