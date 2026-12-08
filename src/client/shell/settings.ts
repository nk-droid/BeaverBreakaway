import type { ControlsSetting } from './device.ts';
import { readJson, writeJson } from './storage.ts';

/**
 * Player settings kept on this device. The shape mirrors the profile's
 * `preferences` (contracts/storage.ts ProfileRecord): `reducedMotion: null`
 * means "follow the system setting".
 */
export type Settings = {
  sound: boolean;
  reducedMotion: boolean | null;
  /** First-time help has been shown (it stays reopenable). */
  helpSeen: boolean;
  /** Touch controls: automatic joystick, or the selected joystick / pad. Desktop stays keyboard-only (D-047). */
  controls: ControlsSetting;
/** Lighter effects and a steady 30 FPS, applied when the next race mounts. */
  performance: boolean;
};

export const DEFAULT_SETTINGS: Settings = { sound: true, reducedMotion: null, helpSeen: false, controls: 'auto',
  performance: false,
};

export const parseSettings = (value: unknown): Settings => {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_SETTINGS };
  const v = value as Record<string, unknown>;
  return {
    sound: typeof v.sound === 'boolean' ? v.sound : DEFAULT_SETTINGS.sound,
    reducedMotion: typeof v.reducedMotion === 'boolean' ? v.reducedMotion : null,
    helpSeen: v.helpSeen === true,
    controls: v.controls === 'joystick' || v.controls === 'pad' ? v.controls : 'auto',
  performance: v.performance === true,
  };
};

export type SettingsStore = {
  get(): Settings;
  set(patch: Partial<Settings>): Settings;
  subscribe(listener: (settings: Settings) => void): () => void;
  /** Effective reduced motion: the setting, else the system preference. */
  reducedMotion(): boolean;
};

const systemReducedMotion = (): boolean => {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    return false;
  }
};

export const createSettingsStore = (): SettingsStore => {
  let current = parseSettings(readJson('settings'));
  const listeners = new Set<(settings: Settings) => void>();
  const notify = (): void => {
    for (const listener of listeners) listener(current);
  };
  try {
    globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener('change', notify);
  } catch {
    // Older engines without media query listeners keep the initial value.
  }
  return {
    get: () => current,
    set: (patch) => {
      current = { ...current, ...patch };
      writeJson('settings', current);
      notify();
      return current;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reducedMotion: () => current.reducedMotion ?? systemReducedMotion(),
  };
};

/** Reflects settings on <html> so CSS can honour them (`data-motion`, `data-sound`). */
export const applySettingsToDocument = (store: SettingsStore, root: HTMLElement = document.documentElement): (() => void) => {
  const apply = (): void => {
    root.dataset.motion = store.reducedMotion() ? 'reduce' : 'full';
    root.dataset.sound = store.get().sound ? 'on' : 'off';
  root.dataset.performance = store.get().performance ? 'on' : 'off';
  };
  apply();
  return store.subscribe(apply);
};
