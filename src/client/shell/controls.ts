import { h, icon } from './dom.ts';
import type { PlayMode } from './format.ts';
import type { IconName } from './icons.ts';
import { controlScheme, controlsOverride, currentEnv, deviceClass, type ControlsSetting } from './device.ts';
import type { SettingsStore } from './settings.ts';

/** Small shared controls: the sound toggle and the ranked/practice/guest badge. */

/** A sound toggle with icon and text; state lives in settings. */
export const soundToggle = (settings: SettingsStore, compact = false): { el: HTMLButtonElement; destroy(): void } => {
  const label = h('span', { class: 'btn-text' });
  const el = h('button', { class: `btn btn-chip sound-toggle${compact ? ' is-compact' : ''}` });
  const render = (): void => {
    const on = settings.get().sound;
    el.setAttribute('aria-pressed', String(on));
    el.setAttribute('aria-label', on ? 'Sound on. Turn sound off' : 'Sound off. Turn sound on');
    label.textContent = on ? 'Sound on' : 'Sound off';
    el.replaceChildren(icon(on ? 'soundOn' : 'soundOff'), label);
  };
  el.addEventListener('click', () => settings.set({ sound: !settings.get().sound }));
  render();
  const off = settings.subscribe(render);
  return { el, destroy: off };
};

/** What a badge says a round counts for: a logged-out guest races live, unranked (D-046). */
export type BadgeMode = PlayMode | 'guest';

const BADGES: Readonly<Record<BadgeMode, { icon: IconName; word: string }>> = {
  ranked: { icon: 'trophy', word: 'Ranked' },
  practice: { icon: 'leaf', word: 'Practice' },
  guest: { icon: 'user', word: 'Guest' },
};

/** "Ranked" (trophy, solid), "Practice" (leaf, dashed) or "Guest" (person, river blue): icon, word and shape. */
export const modeBadge = (mode: BadgeMode): HTMLSpanElement =>
  h('span', { class: 'mode-badge', data: { mode } }, icon(BADGES[mode].icon), h('span', { text: BADGES[mode].word }));

/** Whether this device steers with the touch joystick (D-036), honouring the setting and URL override. */
export const detectTouch = (controls: ControlsSetting = 'auto'): boolean =>
  controlScheme(deviceClass(currentEnv()), controls, controlsOverride()) === 'joystick';
