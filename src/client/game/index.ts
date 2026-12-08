import * as Phaser from 'phaser';
import type { GameModule, MountGame } from '../shell/session.ts';
import { prepaint, prepaintLive } from './art/prepaint.ts';
import { MiniMap } from './minimap.ts';
import { debugParam, GameRuntime } from './runtime.ts';
import { RiverScene } from './scene.ts';
import { leanRendering } from './render-policy.ts';
import { RenderSurface } from './surface.ts';
import { hudInset, touchControlInset } from './viewport.ts';

/**
 * The game module (A21), loaded lazily by the shell during Starting so the
 * launch screens never wait for Phaser. The canvas is sized to the field in
 * device pixels; the camera shows the whole 24 x 24 world, or on a small
 * field follows the beaver with a mini-map in the corner (D-039). Resizing
 * or rotating only changes the view, never the round.
 */

export const mountGame: MountGame = (container, session, hooks) => {
  const runtime = new GameRuntime(session, hooks);
  const fps = Number(debugParam('fps') ?? 0);
  const surface = new RenderSurface(container, fps);
  const minimap = new MiniMap(session.manifest, { pixelRatio: () => surface.ratio, topInset: () => hudInset(container), bottomInset: () => touchControlInset(container) });
  container.append(minimap.el);
  const scene = new RiverScene(runtime, {
    reducedMotion: () => session.settings.reducedMotion(),
    pixelRatio: () => surface.ratio,
    viewport: () => surface.size,
    quality: () => surface.quality,
    onFrame: (now) => surface.frame(now),
    minimap,
  });
  const pixels = surface.pixels;
  const lean = leanRendering();
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: container,
    backgroundColor: '#4a7a3c',
    scale: { mode: Phaser.Scale.NONE, width: pixels.width, height: pixels.height, zoom: 1 / surface.ratio },
    render: { antialias: !lean, antialiasGL: surface.quality === 'high', roundPixels: true, powerPreference: lean ? 'default' : 'high-performance' },
    audio: { noAudio: true },
    input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    banner: false,
    fps: { smoothStep: false, target: surface.fps, limit: surface.loopFpsLimit, ...(fps > 0 ? { target: fps, limit: fps, forceSetTimeOut: true } : {}) },
    scene,
  });

  surface.attach(game);
  const resize = (): void => surface.resize();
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
      surface.destroy();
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
  prepareLive: prepaintLive,
};
