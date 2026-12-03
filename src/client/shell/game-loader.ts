import type { GameModule } from './session.ts';

/**
 * Loads the game module lazily so the launch screens never wait for
 * Phaser. Until A21 provides src/client/game, the shell runs the
 * placeholder, which records real transcripts but renders a static map.
 * A21 changes this one import to `import('../game/index.ts')`.
 */
export const loadGameModule = async (): Promise<GameModule> => (await import('./placeholder-game.ts')).placeholderGame;
