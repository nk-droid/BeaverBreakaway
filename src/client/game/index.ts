import * as Phaser from 'phaser';
import type { GameModule, MountGame } from '../shell/session.ts';
import { prepaint } from './art/prepaint.ts';
import { debugParam, GameRuntime } from './runtime.ts';
import { RiverScene } from './scene.ts';

/**
 * The game module (A21), loaded lazily by the shell during Starting so the
 * launch screens never wait for Phaser. The canvas is sized to the square
 * field in device pixels and the camera scales the fixed 24 x 24 world into
 * it, so resizing or rotating only changes the zoom, never the round.
 */

const pixelRatio = (): number => Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));

export const mountGame: MountGame = (container, session, hooks) => {
  const runtime = new GameRuntime(session, hooks);
  const scene = new RiverScene(runtime, { reducedMotion: () => session.settings.reducedMotion() });
  const measure = (): number => Math.max(64, Math.floor(Math.min(container.clientWidth, container.clientHeight)));
  const size = measure();
  const ratio = pixelRatio();
  const fps = Number(debugParam('fps') ?? 0);
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: container,
    backgroundColor: '#4a7a3c',
    scale: { mode: Phaser.Scale.NONE, width: size * ratio, height: size * ratio, zoom: 1 / ratio },
    render: { antialias: true, powerPreference: 'low-power' },
    audio: { noAudio: true },
    input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    banner: false,
    ...(fps > 0 ? { fps: { target: fps, forceSetTimeOut: true } } : {}),
    scene,
  });

  const resize = (): void => {
    if (!game.isBooted) return;
    const next = measure();
    const r = pixelRatio();
    if (Math.round(game.scale.width) === next * r) return;
    game.scale.setZoom(1 / r);
    game.scale.resize(next * r, next * r);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  const debug = globalThis as unknown as { __bbDebug?: boolean; __bbScene?: RiverScene; __bbCanvasSize?: () => number };
  if (debug.__bbDebug) {
    debug.__bbScene = scene;
    debug.__bbCanvasSize = () => game.scale.width;
  }

  return {
    start: () => runtime.start(),
    end: () => runtime.end(),
    setPaused: (paused) => runtime.setPaused(paused),
    resize,
    destroy: () => {
      observer.disconnect();
      runtime.destroy();
      game.destroy(true);
    },
  };
};

export const gameModule: GameModule = {
  // Paints the round's textures ahead (the shell calls this while it loads), so the scene starts at once.
  prepare: (manifest) => prepaint(manifest),
  mountGame,
};
