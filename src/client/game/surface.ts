import type * as Phaser from 'phaser';
import { currentEnv } from '../shell/device.ts';
import { FrameBudget, type RenderQuality } from './quality.ts';
import { renderSize } from './viewport.ts';

/** Shared solo/live backing canvas. CSS viewport size never changes with quality. */
export class RenderSurface {
  private readonly budget = new FrameBudget(currentEnv().coarse, document.documentElement.dataset.performance === 'on');
  private readonly container: HTMLElement;
  private readonly observer: ResizeObserver;
  private readonly fixedFps: number;
  private game: Phaser.Game | null = null;
  private destroyed = false;
  private pending = false;
  size: { width: number; height: number };
  pixels: { width: number; height: number; ratio: number };

  constructor(container: HTMLElement, fixedFps = 0) {
    this.container = container;
    this.fixedFps = fixedFps;
    this.container.dataset.quality = this.quality;
    this.size = this.measure();
    this.pixels = renderSize(this.size.width, this.size.height, globalThis.devicePixelRatio, this.quality);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(container);
  }

  get quality(): RenderQuality {
    return this.budget.quality;
  }

  get ratio(): number {
    return this.pixels.ratio;
  }

  get fps(): number {
    return this.fixedFps > 0 ? this.fixedFps : this.budget.fps;
  }

  /** Pass 0 to Phaser at 60 Hz so native vsync drives frames without modulo skipping. */
  get loopFpsLimit(): number {
    return this.fixedFps > 0 ? this.fixedFps : this.budget.fps < 60 ? this.budget.fps : 0;
  }

  attach(game: Phaser.Game): void {
    this.game = game;
    const debug = globalThis as unknown as { __bbDebug?: boolean; __bbRender?: RenderSurface };
    if (debug.__bbDebug) debug.__bbRender = this;
  }

  frame(now: number): void {
    if (!this.budget.observe(now, document.hidden) || this.pending) return;
    this.pending = true;
    // Finish this frame before reallocating the WebGL backing canvas.
    queueMicrotask(() => {
      this.pending = false;
      if (!this.destroyed) {
        this.container.dataset.quality = this.quality;
        this.game?.loop.setFPSLimit(this.loopFpsLimit);
        this.resize();
      }
    });
  }

  private measure(): { width: number; height: number } {
    return { width: Math.max(64, Math.floor(this.container.clientWidth)), height: Math.max(64, Math.floor(this.container.clientHeight)) };
  }

  resize(): void {
    const game = this.game;
    if (!game?.isBooted || this.destroyed) return;
    const size = this.measure();
    const pixels = renderSize(size.width, size.height, globalThis.devicePixelRatio, this.quality);
    if (size.width === this.size.width && size.height === this.size.height && pixels.ratio === this.ratio && game.scale.width === pixels.width && game.scale.height === pixels.height) return;
    this.size = size;
    this.pixels = pixels;
    game.scale.setZoom(1 / this.ratio);
    game.scale.resize(pixels.width, pixels.height);
  }

  destroy(): void {
    this.destroyed = true;
    this.observer.disconnect();
    delete this.container.dataset.quality;
    this.game = null;
  }
}
