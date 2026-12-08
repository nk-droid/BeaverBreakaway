import * as Phaser from 'phaser';
import type { GameModule, MountGame } from '../shell/session.ts';
import { prepaint } from './art/prepaint.ts';
import { MiniMap } from './minimap.ts';
import { debugParam, GameRuntime } from './runtime.ts';
import { RiverScene } from './scene.ts';
import { hudInset, renderSize, touchControlInset } from './viewport.ts';

/**
 * The game module (A21), loaded lazily by the shell during Starting so the
 * launch screens never wait for Phaser. The canvas is sized to the field in
 * device pixels; the camera shows the whole 24 x 24 world, or on a small
 * field follows the beaver with a mini-map in the corner (D-039). Resizing
 * or rotating only changes the view, never the round.
 */

export const mountGame: MountGame = (container, session, hooks) => {
  const runtime = new GameRuntime(session, hooks);
  let ratio = 1;
  const minimap = new MiniMap(session.manifest, { pixelRatio: () => ratio, topInset: () => hudInset(container), bottomInset: () => touchControlInset(container) });
  container.append(minimap.el);
  const scene = new RiverScene(runtime, { reducedMotion: () => session.settings.reducedMotion(), pixelRatio: () => ratio, minimap });
  const measure = (): { width: number; height: number } => ({
    width: Math.max(64, Math.floor(container.clientWidth)),
    height: Math.max(64, Math.floor(container.clientHeight)),
  });
  const size = measure();
  const pixels = renderSize(size.width, size.height, globalThis.devicePixelRatio);
  ratio = pixels.ratio;
  const fps = Number(debugParam('fps') ?? 0);
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: container,
    backgroundColor: '#4a7a3c',
    scale: { mode: Phaser.Scale.NONE, width: pixels.width, height: pixels.height, zoom: 1 / ratio },
    render: { antialias: true, powerPreference: 'high-performance' },
    audio: { noAudio: true },
    input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    banner: false,
    ...(fps > 0 ? { fps: { target: fps, forceSetTimeOut: true } } : {}),
    scene,
  });

  const resize = (): void => {
    if (!game.isBooted) return;
    const next = measure();
    const pixels = renderSize(next.width, next.height, globalThis.devicePixelRatio);
    if (pixels.ratio === ratio && game.scale.width === pixels.width && game.scale.height === pixels.height) return;
    ratio = pixels.ratio;
    game.scale.setZoom(1 / ratio);
    game.scale.resize(pixels.width, pixels.height);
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
