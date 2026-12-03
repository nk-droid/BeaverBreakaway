import { h, icon } from './dom.ts';
import type { PlayMode } from './format.ts';
import type { SettingsStore } from './settings.ts';

/** Small shared controls: the sound toggle and the ranked/practice badge. */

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

/** "Ranked" (trophy, solid) or "Practice" (leaf, dashed): icon, word and shape. */
export const modeBadge = (mode: PlayMode): HTMLSpanElement =>
  h(
    'span',
    { class: 'mode-badge', data: { mode } },
    icon(mode === 'ranked' ? 'trophy' : 'leaf'),
    h('span', { text: mode === 'ranked' ? 'Ranked' : 'Practice' })
  );

/** Whether to show touch controls: a coarse pointer or touch points, or `?touch=1|0`. */
export const detectTouch = (): boolean => {
  try {
    const forced = new URLSearchParams(location.search).get('touch');
    if (forced === '1') return true;
    if (forced === '0') return false;
    return matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
  } catch {
    return false;
  }
};
