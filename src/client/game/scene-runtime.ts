import type * as Phaser from 'phaser';
import type { Game, GameEvent } from '../../shared/contracts/engine.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import type { Atlas } from './art/beaver.ts';
import type { MiniMapBeaver } from './minimap.ts';

/**
 * What the RiverScene reads from whatever drives it: the solo GameRuntime,
 * or the live match runtime (src/client/live), which presents the local
 * player's beaver in the same solo shape and adds the other beavers through
 * an extension. Rendering never writes back into either.
 */

export type FrameResult = { alpha: number; events: GameEvent[]; running: boolean };

export type SceneDriver = {
  /** The beaver the scene draws as the player's own, in bb-rules-1 shape. */
  readonly game: Game;
  /** Clock instant of tick 0 (the camera's intro is timed from it). */
  readonly startAtMs: number;
  pose(alpha: number): { x: number; y: number };
  timeLeftMs(now: number): number;
};

/** Scene internals an extension may use to fit in (depths, sprite scales, motion setting). */
export type SceneKit = {
  sortedDepth(yPx: number): number;
  depth: {
    readonly ring: number;
    readonly shadows: number;
    readonly rope: number;
    readonly badge: number;
    readonly fx: number;
    readonly label: number;
  };
  scale: { readonly beaver: number; readonly trainLog: number; readonly log: number; readonly badge: number };
  reducedMotion(): boolean;
  quality?(): import('./quality.ts').RenderQuality;
  /** Device px per CSS px of the canvas (for things drawn at CSS size, like name tags). */
  pixelRatio(): number;
  /** Where the scene drew the player's beaver this frame (world px, interpolated and smoothed). */
  player?(): { x: number; y: number };
  /** Exact rendered transform & frame of the local player's beaver for synced overlays (live hat). */
  playerRenderState?(): { x: number; y: number; view: number; pose: number; scaleX: number; scaleY: number; alpha: number; tinted: boolean; depth: number; resolution: number };
  /** Visual recoil offset on the local player's sprite (presentation only). */
  setPlayerRecoil?(x: number, y: number): void;
  /** Kicks the local player squash/stretch spring, optional screen shake and impact flash tint. */
  kickPlayer?(squash: number, shakeMs?: number, shakeIntensity?: number, flashMs?: number): void;
  /** Remaining bump-cooldown fraction (0..1) for subtle immunity shimmer on the local beaver. */
  setPlayerCooldown?(fraction: number): void;
  /** Spawns scene-managed impact particles at a world pixel coordinate. */
  burstAt?(key: 'bb-chip' | 'bb-puff' | 'bb-spark' | 'bb-ring' | 'bb-drop', x: number, y: number, count: number, speed: number, life: number, scale?: number): void;
  /** Pops a clamped floating combat/status label in world pixels. */
  floatingLabel?(text: string, x: number, y: number, life?: number, size?: number): void;
  /** Moves an extension GameObject into the scene's dedicated y-sorted layer. */
  addSorted?(obj: Phaser.GameObjects.GameObject): void;
};

/** Extra layers drawn by the runtime's owner (the live match draws the other beavers). */
export type SceneExtension = {
  create(scene: Phaser.Scene, kit: SceneKit): void;
  draw(alpha: number, time: number, delta: number): void;
  destroy?(): void;
};

export type SceneRuntime = {
  readonly session: { readonly manifest: DailyManifest; readonly clock: { now(): number } };
  readonly driver: SceneDriver;
  frame(now: number): FrameResult;
  /**
   * Live matches: logs on the ground can move (a bump scatters them). The
   * scene re-reads positions with `logAt` whenever this number changes.
   */
  logsVersion?(): number;
  logAt?(id: string): { x: number; y: number } | null;
  /** Live matches: the player's beaver atlas (the slot's hat on the solo frames, same layout). */
  playerAtlas?(base: Atlas): Atlas;
  /** Live matches: construction ticks left on a building bridge, whoever builds it (else the player's own). */
  bridgeTicksLeft?(bridgeId: string): number | null;
  /** Live matches: every beaver for the mini-map (the scene otherwise shows only the player's). */
  minimapBeavers?(self: { x: number; y: number; facing: number }): MiniMapBeaver[];
  /** Live visual-only steering direction for immediate facing response before the next 30 Hz tick. */
  liveDirection?(): number;
  readonly extension?: SceneExtension;
};
