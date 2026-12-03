import { buildHintLabel, type BuildHint, type InputController } from '../input/controller.ts';
import { modeBadge, soundToggle, detectTouch } from './controls.ts';
import { h, icon, setText } from './dom.ts';
import type { PlayMode } from './format.ts';
import type { HudController, HudState } from './session.ts';
import type { SettingsStore } from './settings.ts';

/**
 * The play screen's layout: HUD, a square letterboxed playfield and the
 * controls, arranged by CSS for portrait phones (controls below), landscape
 * phones and desktop (controls beside). Resizing or rotating only re-runs
 * CSS layout and reports the new field size; nothing is rebuilt, so the
 * round, the screen state and the input bindings survive.
 */

export type PlayStage = {
  root: HTMLElement;
  /** The square playfield; the game renders into `gameHost`. */
  field: HTMLElement;
  gameHost: HTMLElement;
  /** Countdown and pause messages sit above the game. */
  overlay: HTMLElement;
  hud: HudController;
  fieldSize(): number;
  destroy(): void;
};

export type PlayStageOptions = {
  mode: PlayMode;
  input: InputController;
  settings: SettingsStore;
  /** Practice only: shows an End button. */
  onEnd?: () => void;
  /** Practice only: shows a Pause button (and Escape); returns whether now paused. */
  onPause?: (paused: boolean) => boolean;
  onResize?: (size: number) => void;
};

const formatClock = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

const stat = (name: string, iconName: 'clock' | 'lodge' | 'log', label: string): { el: HTMLElement; value: HTMLElement } => {
  const value = h('b', { class: 'hud-value' });
  const el = h('div', { class: 'hud-stat', data: { stat: name } }, icon(iconName), h('span', { class: 'hud-label', text: label }), value);
  return { el, value };
};

export const createPlayStage = (options: PlayStageOptions): PlayStage => {
  const { input, settings } = options;
  const time = stat('time', 'clock', 'Time');
  const banked = stat('banked', 'lodge', 'Banked');
  const carried = stat('carried', 'log', 'Carrying');
  const homeChip = h('div', { class: 'hud-home', hidden: true }, icon('lodge'), h('span', { text: 'Head home!' }));
  const live = h('div', { class: 'sr-only', role: 'status', attrs: { 'aria-live': 'polite' } });
  const toast = h('div', { class: 'play-toast', attrs: { 'aria-hidden': 'true' } });
  const sound = soundToggle(settings, true);
  const end = options.onEnd
    ? h('button', { class: 'btn btn-chip end-btn', onClick: () => options.onEnd?.() }, icon('flag'), h('span', { class: 'btn-text', text: 'End' }))
    : null;
  const pauseText = h('span', { class: 'btn-text', text: 'Pause' });
  const pause = options.onPause
    ? h('button', { class: 'btn btn-chip pause-btn', attrs: { 'aria-pressed': 'false' } }, icon('pause'), pauseText)
    : null;

  const hudEl = h(
    'header',
    { class: 'play-hud', label: 'Round status' },
    h('div', { class: 'hud-stats' }, time.el, banked.el, carried.el),
    h('div', { class: 'hud-tools' }, modeBadge(options.mode), sound.el)
  );

  const gameHost = h('div', { class: 'play-game' });
  const overlay = h('div', { class: 'play-overlay' });
  const field = h(
    'div',
    { class: 'play-field', role: 'application', label: 'Playfield', attrs: { tabindex: '-1' } },
    gameHost,
    overlay,
    toast,
    homeChip
  );

  const knob = h('div', { class: 'stick-knob' });
  const base = h('div', { class: 'stick-base', attrs: { 'data-stick-base': '' } }, knob);
  const stickZone = h(
    'div',
    { class: 'stick-zone', label: 'Steering area: drag to move' },
    base,
    h('span', { class: 'stick-hint' }, icon('hand'), h('span', { text: 'Drag here to steer' }))
  );
  const buildLabel = h('span', { class: 'build-label' });
  const buildDetail = h('span', { class: 'build-detail' });
  const buildButton = h('button', { class: 'build-btn' }, icon('bridge'), buildLabel, buildDetail);
  const keyHints = h(
    'div',
    { class: 'key-hints' },
    h('p', {}, icon('keyboard'), h('span', { text: 'Move: WASD or arrow keys' })),
    h('p', {}, icon('bridge'), h('span', { text: 'Build: Space' }))
  );

  const root = h(
    'div',
    { class: 'play', data: { mode: options.mode, touch: String(detectTouch()) } },
    hudEl,
    h('div', { class: 'play-field-cell' }, field),
    h('div', { class: 'play-side play-left' }, stickZone, keyHints),
    h('div', { class: 'play-side play-right' }, pause || end ? h('div', { class: 'play-tools' }, pause, end) : null, buildButton),
    live
  );

  const renderHint = (hint: BuildHint): void => {
    const { label, detail } = buildHintLabel(hint);
    setText(buildLabel, label);
    setText(buildDetail, detail);
    buildButton.dataset.state = hint.kind;
    buildButton.setAttribute('aria-label', `${label}: ${detail}`);
  };
  renderHint(input.buildHint);
  const offHint = input.onBuildHint(renderHint);
  input.attach({ window, stickZone, buildButton });

  // Practice pause: the button, or Escape when focus is not in a field.
  let paused = false;
  const pauseCard = h(
    'div',
    { class: 'pause-card', role: 'dialog', label: 'Paused' },
    h('b', { text: 'Paused' }),
    h('p', { text: 'Practice is waiting for you.' }),
    h('button', { class: 'btn btn-primary', onClick: () => togglePause(false) }, icon('play'), h('span', { text: 'Resume' }))
  );
  const togglePause = (want: boolean): void => {
    if (!options.onPause) return;
    paused = options.onPause(want);
    pause?.setAttribute('aria-pressed', String(paused));
    pause?.replaceChildren(icon(paused ? 'play' : 'pause'), pauseText);
    pauseText.textContent = paused ? 'Resume' : 'Pause';
    if (paused) {
      overlay.replaceChildren(pauseCard);
      pauseCard.querySelector('button')?.focus({ preventScroll: true });
    } else {
      if (pauseCard.isConnected) pauseCard.remove();
      field.focus({ preventScroll: true });
    }
  };
  pause?.addEventListener('click', () => togglePause(!paused));
  const onEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !options.onPause) return;
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    event.preventDefault();
    togglePause(!paused);
  };
  window.addEventListener('keydown', onEscape);

  const onFirstTouch = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' && root.dataset.touch !== 'true') root.dataset.touch = 'true';
  };
  window.addEventListener('pointerdown', onFirstTouch, { passive: true });

  let size = 0;
  const observer = new ResizeObserver(() => {
    const next = Math.floor(field.getBoundingClientRect().width);
    if (next > 0 && next !== size) {
      size = next;
      root.style.setProperty('--field-px', `${size}px`);
      options.onResize?.(size);
    }
  });
  observer.observe(field);

  const state: HudState = { score: 0, carried: 0, capacity: 12, timeLeftMs: 60_000, returnHome: false };
  let toastTimer = 0;
  const hud: HudController = {
    update: (patch) => {
      Object.assign(state, patch);
      setText(time.value, formatClock(state.timeLeftMs));
      time.el.dataset.warn = String(state.timeLeftMs <= 10_000);
      setText(banked.value, String(state.score));
      setText(carried.value, `${state.carried}/${state.capacity}`);
      carried.el.dataset.full = String(state.carried >= state.capacity);
      homeChip.hidden = !state.returnHome;
    },
    announce: (text) => {
      live.textContent = text;
      toast.textContent = text;
      toast.dataset.show = 'true';
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => delete toast.dataset.show, 1600);
    },
  };
  hud.update({});

  return {
    root,
    field,
    gameHost,
    overlay,
    hud,
    fieldSize: () => size,
    destroy: () => {
      observer.disconnect();
      window.removeEventListener('pointerdown', onFirstTouch);
      window.removeEventListener('keydown', onEscape);
      window.clearTimeout(toastTimer);
      offHint();
      sound.destroy();
      input.destroy();
      root.remove();
    },
  };
};
