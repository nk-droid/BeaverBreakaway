import { currentEnv } from '../shell/device.ts';

/** Start conservatively in embedded touch WebViews; no GPU resize during a race. */
export const leanRendering = (): boolean => currentEnv().coarse ||
  (typeof document !== 'undefined' && document.documentElement.dataset.performance === 'on');
