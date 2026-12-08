import * as Phaser from 'phaser';
import { debugParam } from '../game/runtime.ts';
import { MiniMap } from '../game/minimap.ts';
import { RiverScene } from '../game/scene.ts';
import { leanRendering } from '../game/render-policy.ts';
import { RenderSurface } from '../game/surface.ts';
import { hudInset, touchControlInset } from '../game/viewport.ts';
import { LiveBeaversView } from './beavers.ts';
import type { LiveNet } from './net.ts';
import { createPilot } from './pilot.ts';
import { LiveRuntime, type LiveHooks, type LiveSession } from './runtime.ts';

/**
 * Mounts a live match's Phaser canvas (loaded lazily with the game chunk).
 * Same canvas sizing as solo play (src/client/game/index.ts): the canvas
 * matches the field (square or not) in device pixels; the scene's camera
 * shows the whole world or follows our beaver with the mini-map, so a resize
 * or rotation only changes the view.
 */

export type LiveMount = { runtime: LiveRuntime; resize(): void; destroy(): void; view: LiveBeaversView;
};

/** Builds the match runtime (lazily, with the engine) and its canvas. */
export const mountLiveMatch = (
  container: HTMLElement,
  session: LiveSession,
  hooks: LiveHooks,
  net: LiveNet,
  options: { reducedMotion: () => boolean; pilot: string | null }
): LiveMount => {
  const runtime = new LiveRuntime(session, hooks, net, { pilot: options.pilot ? createPilot(options.pilot, session.manifest) : null,
  });
  try {
    return { runtime, ...mountLiveGame(container, runtime, options.reducedMotion),
    };
  } catch (error) {
    runtime.destroy();
    throw error;
  }
};

export const mountLiveGame = (container: HTMLElement, runtime: LiveRuntime, reducedMotion: () => boolean): Omit<LiveMount, 'runtime'> => {
  const view = new LiveBeaversView({
    manifest: runtime.session.manifest,
    flights: () => runtime.flights(),
    state: () => runtime.sim.game.state,
    mySlot: runtime.mySlot,
    nameOf: (slot) => runtime.nameOf(slot),
    myPose: (alpha) => runtime.driver.pose(alpha),
    pose: (slot, alpha) => runtime.sim.pose(slot, alpha),
    onLiveEvents: (listener) => runtime.onLiveEvents(listener),
  });
  runtime.extension = view;
  const fps = Number(debugParam('fps') ?? 0);
  const surface = new RenderSurface(container, fps);
  // The camera follows our beaver on small fields, with every beaver on the mini-map (D-039).
  const minimap = new MiniMap(runtime.session.manifest, { pixelRatio: () => surface.ratio, topInset: () => hudInset(container), bottomInset: () => touchControlInset(container),
  });
  container.append(minimap.el);
  const scene = new RiverScene(runtime, { reducedMotion, pixelRatio: () => surface.ratio, viewport: () => surface.size, quality: () => surface.quality, onFrame: (now) => surface.frame(now), minimap,
  });
  const pixels = surface.pixels;
  const lean = leanRendering();
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: container,
    backgroundColor: '#4a7a3c',
    scale: { mode: Phaser.Scale.NONE, width: pixels.width, height: pixels.height, zoom: 1 / surface.ratio,
    },
    render: { antialias: !lean, antialiasGL: surface.quality === 'high', roundPixels: true, powerPreference: lean ? 'default' : 'high-performance',
    },
    audio: { noAudio: true },
    input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    banner: false,
    fps: { smoothStep: false, target: surface.fps,
      limit: surface.loopFpsLimit,
      ...(fps > 0 ? { target: fps, limit: fps, forceSetTimeOut: true } : {}),
    },
    scene,
  });
  surface.attach(game);
  const resize = (): void => surface.resize();
  const debug = globalThis as unknown as { __bbDebug?: boolean; __bbScene?: RiverScene; __bbCanvasSize?: () => number; __bbLiveView?: LiveBeaversView; __bbMiniMap?: MiniMap;
  };
  if (debug.__bbDebug) {
    debug.__bbScene = scene;
    debug.__bbCanvasSize = () => game.scale.width;
    debug.__bbLiveView = view;
    debug.__bbMiniMap = minimap;
  }
  return {
    view,
    resize,
    destroy: () => {
      surface.destroy();
      minimap.destroy();
      game.destroy(true);
    },
  };
};
