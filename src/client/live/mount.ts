import * as Phaser from 'phaser';
import { debugParam } from '../game/runtime.ts';
import { RiverScene } from '../game/scene.ts';
import { LiveBeaversView } from './beavers.ts';
import type { LiveNet } from './net.ts';
import { createPilot } from './pilot.ts';
import { LiveRuntime, type LiveHooks, type LiveSession } from './runtime.ts';

/**
 * Mounts a live match's Phaser canvas (loaded lazily with the game chunk).
 * Same canvas sizing as solo play (src/client/game/index.ts): the canvas
 * matches the square field in device pixels and the camera fits the world,
 * so a resize or rotation only changes the zoom.
 */

const pixelRatio = (): number => Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));

export type LiveMount = { runtime: LiveRuntime; resize(): void; destroy(): void; view: LiveBeaversView };

/** Builds the match runtime (lazily, with the engine) and its canvas. */
export const mountLiveMatch = (
  container: HTMLElement,
  session: LiveSession,
  hooks: LiveHooks,
  net: LiveNet,
  options: { reducedMotion: () => boolean; pilot: string | null }
): LiveMount => {
  const runtime = new LiveRuntime(session, hooks, net, { pilot: options.pilot ? createPilot(options.pilot, session.manifest) : null });
  try {
    return { runtime, ...mountLiveGame(container, runtime, options.reducedMotion) };
  } catch (error) {
    runtime.destroy();
    throw error;
  }
};

export const mountLiveGame = (container: HTMLElement, runtime: LiveRuntime, reducedMotion: () => boolean): Omit<LiveMount, 'runtime'> => {
  const view = new LiveBeaversView({
    state: () => runtime.sim.game.state,
    mySlot: runtime.mySlot,
    nameOf: (slot) => runtime.nameOf(slot),
    myPose: (alpha) => runtime.driver.pose(alpha),
    onLiveEvents: (listener) => runtime.onLiveEvents(listener),
  });
  runtime.extension = view;
  const scene = new RiverScene(runtime, { reducedMotion });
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
  const debug = globalThis as unknown as { __bbDebug?: boolean; __bbScene?: RiverScene; __bbCanvasSize?: () => number; __bbLiveView?: LiveBeaversView };
  if (debug.__bbDebug) {
    debug.__bbScene = scene;
    debug.__bbCanvasSize = () => game.scale.width;
    debug.__bbLiveView = view;
  }
  return {
    view,
    resize,
    destroy: () => {
      observer.disconnect();
      game.destroy(true);
    },
  };
};
