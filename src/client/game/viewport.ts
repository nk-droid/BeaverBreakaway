import { QUALITY_LIMITS, type RenderQuality } from './quality.ts';

/** Bound GPU fill cost on Retina/3x screens, independently of CSS map size. */
export const MAX_RENDER_PIXELS = QUALITY_LIMITS.high.pixels;
export const MAX_RENDER_RATIO = 2;

export const renderSize = (width: number, height: number, dpr = 1, quality: RenderQuality = 'high'): { width: number; height: number; ratio: number } => {
  const w = Math.max(64, Math.floor(width));
  const h = Math.max(64, Math.floor(height));
  const limit = QUALITY_LIMITS[quality];
  const ratio = Math.min(limit.ratio, Math.max(1, dpr || 1), Math.sqrt(limit.pixels / (w * h)));
  return { width: Math.floor(w * ratio), height: Math.floor(h * ratio), ratio };
};

/** Only read layout when the map resizes, never in the render loop. */
export const hudInset = (container: HTMLElement): number => {
  const stage = container.closest<HTMLElement>('.play');
  return stage?.dataset.arrange === 'overlay' ? (stage.querySelector<HTMLElement>('.play-hud')?.offsetHeight ?? 0) : 0;
};

export const touchControlInset = (container: HTMLElement): number => {
  const stage = container.closest<HTMLElement>('.play');
  const controls = stage?.querySelector<HTMLElement>('.play-right') ?? stage?.querySelector<HTMLElement>('.play-left');
  return stage?.dataset.arrange === 'overlay' && controls ? stage.getBoundingClientRect().bottom - controls.getBoundingClientRect().top : 0;
};
