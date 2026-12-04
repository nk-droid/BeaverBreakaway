import * as Phaser from 'phaser';
import type { GameModule, MountGame } from '../shell/session.ts';
import { prepaint } from './art/prepaint.ts';
import { MiniMap } from './minimap.ts';
import { debugParam, GameRuntime } from './runtime.ts';
import { RiverScene } from './scene.ts';

/**
 * The game module (A21), loaded lazily by the shell during Starting so the
 * launch screens never wait for Phaser. The canvas is sized to the field in
 * device pixels; the camera shows the whole 24 x 24 world, or on a small
 * field follows the beaver with a mini-map in the corner (D-039). Resizing
 * or rotating only changes the view, never the round.
 */

const pixelRatio = (): number => Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));

export const mountGame: MountGame = (container, session, hooks) => {
  const runtime = new GameRuntime(session, hooks);
  let ratio = pixelRatio();
  const minimap = new MiniMap(session.manifest, { pixelRatio: () => ratio });
  container.append(minimap.el);
  const scene = new RiverScene(runtime, { reducedMotion: () => session.settings.reducedMotion(), pixelRatio: () => ratio, minimap });
  const measure = (): { width: number; height: number } => ({
    width: Math.max(64, Math.floor(container.clientWidth)),
    height: Math.max(64, Math.floor(container.clientHeight)),
  });
  const size = measure();
  const fps = Number(debugParam('fps') ?? 0);
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: container,
    backgroundColor: '#4a7a3c',
    scale: { mode: Phaser.Scale.NONE, width: size.width * ratio, height: size.height * ratio, zoom: 1 / ratio },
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
    if (r === ratio && Math.round(game.scale.width) === next.width * r && Math.round(game.scale.height) === next.height * r) return;
    ratio = r;
    game.scale.setZoom(1 / r);
    game.scale.resize(next.width * r, next.height * r);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  const debug = globalThis as unknown as { __bbDebug?: boolean; __bbScene?: RiverScene; __bbCanvasSize?: () => number; __bbMiniMap?: MiniMap };
  if (debug.__bbDebug) {
    debug.__bbScene = scene;
    debug.__bbCanvasSize = () => game.scale.width;
    debug.__bbMiniMap = minimap;
  }

  return {
    start: () => runtime.start(),
    end: () => runtime.end(),
    setPaused: (paused) => runtime.setPaused(paused),
    resize,
    destroy: () => {
      observer.disconnect();
      runtime.destroy();
      minimap.destroy();
      game.destroy(true);
    },
  };
};

export const gameModule: GameModule = {
  // Paints the round's textures ahead (the shell calls this while it loads), so the scene starts at once.
  prepare: (manifest) => prepaint(manifest),
  mountGame,
};
