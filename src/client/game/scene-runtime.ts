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
  depth: { readonly shadows: number; readonly rope: number; readonly badge: number; readonly fx: number; readonly label: number };
  scale: { readonly beaver: number; readonly trainLog: number; readonly log: number; readonly badge: number };
  reducedMotion(): boolean;
  /** Device px per CSS px of the canvas (for things drawn at CSS size, like name tags). */
  pixelRatio(): number;
  /** Where the scene drew the player's beaver this frame (world px, interpolated and smoothed). */
  player?(): { x: number; y: number };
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
  readonly extension?: SceneExtension;
};
