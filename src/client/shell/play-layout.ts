import { buildHintLabel, type BuildHint, type InputController } from '../input/controller.ts';
import { PAD_CENTRE, PAD_LABELS, padCellFor } from '../input/pad.ts';
import { modeBadge, soundToggle } from './controls.ts';
import { controlScheme, controlsOverride, currentEnv, deviceClass, playLayout } from './device.ts';
import { h, icon, setText } from './dom.ts';
import type { PlayMode } from './format.ts';
import type { HudController, HudState } from './session.ts';
import type { SettingsStore } from './settings.ts';

/**
 * The play screen's layout (D-036): HUD, the largest square field that
 * leaves room for the controls, and the controls for the device class: a
 * floating stick and a big Build button on phones and tablets, a 3 x 3
 * movement pad, Build and key hints on desktops. `playLayout` decides
 * whether the controls go beside the field or in a band below it, and lets
 * a zoomed field (D-039) grow along the free axis. Resizing or rotating
 * only recomputes sizes and reports the new field size; nothing is rebuilt,
 * so the round, the screen state and the input bindings survive.
 */

export type PlayStage = {
  root: HTMLElement;
  /** The playfield (square unless zoomed, D-039); the game renders into `gameHost`. */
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

  // Controls by device class and setting (D-036): the floating stick, or the 3 x 3 pad.
  const device = deviceClass(currentEnv());
  const scheme = controlScheme(device, settings.get().controls, controlsOverride());
  const knob = h('div', { class: 'stick-knob' });
  const base = h('div', { class: 'stick-base', attrs: { 'data-stick-base': '' } }, knob);
  const stickZone =
    scheme === 'joystick'
      ? h(
          'div',
          { class: 'stick-zone', label: 'Steering area: put your thumb down anywhere here and drag to move' },
          base,
          h('span', { class: 'stick-hint' }, icon('hand'), h('span', { text: 'Drag here to steer' }))
        )
      : null;
  const padCells = PAD_LABELS.map((label, cell) =>
    h(
      'button',
      {
        class: `pad-cell${cell === PAD_CENTRE ? ' pad-stop' : ''}`,
        label: cell === PAD_CENTRE ? 'Stop' : `Move ${label}`,
        data: { cell: String(cell), active: 'false' },
        attrs: { tabindex: '-1' },
      },
      cell === PAD_CENTRE ? h('span', { class: 'pad-dot' }) : icon('back')
    )
  );
  const pad =
    scheme === 'pad' ? h('div', { class: 'move-pad', role: 'group', label: 'Movement pad: hold a direction, release to stop' }, ...padCells) : null;
  const buildLabel = h('span', { class: 'build-label' });
  const buildDetail = h('span', { class: 'build-detail' });
  const buildButton = h('button', { class: 'build-btn' }, icon('bridge'), buildLabel, buildDetail);
  const keyHints = h(
    'div',
    { class: 'key-hints' },
    h('p', {}, icon('keyboard'), h('span', { text: scheme === 'pad' ? 'Move: hold the pad, or WASD / arrow keys' : 'Move: WASD or arrow keys' })),
    h('p', {}, icon('bridge'), h('span', { text: 'Build: Space' }))
  );

  const root = h(
    'div',
    { class: 'play', data: { mode: options.mode, device, controls: scheme, arrange: 'side' } },
    hudEl,
    h('div', { class: 'play-field-cell' }, field),
    h('div', { class: 'play-side play-left' }, stickZone, pad),
    h(
      'div',
      { class: 'play-side play-right' },
      pause || end ? h('div', { class: 'play-tools' }, pause, end) : null,
      device === 'desktop' ? keyHints : null,
      buildButton
    ),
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
  input.attach({ window, stickZone, pad, buildButton });
  // The pad mirrors whatever is steering: its own buttons, or held keys.
  const offChange = input.onChange(() => {
    const active = input.pad.active && input.pad.activeCell === PAD_CENTRE ? PAD_CENTRE : padCellFor(input.currentDirection());
    padCells.forEach((cell, i) => {
      cell.dataset.active = String(i === active);
    });
  });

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

  // Sizes come from playLayout: the largest field that leaves room for the controls.
  const arrange = (): void => {
    const rect = root.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const env = currentEnv();
    const nowDevice = deviceClass({ ...env, width: rect.width, height: rect.height });
    const layout = playLayout({ width: rect.width, height: rect.height, device: nowDevice, scheme });
    root.dataset.device = nowDevice;
    root.dataset.arrange = layout.arrange;
    root.dataset.zoomed = String(layout.zoomed);
    root.style.setProperty('--field', `${layout.field}px`);
    root.style.setProperty('--field-w', `${layout.fieldWidth}px`);
    root.style.setProperty('--field-h', `${layout.fieldHeight}px`);
    root.style.setProperty('--hud-h', `${layout.hud}px`);
    root.style.setProperty('--controls', `${layout.controls}px`);
  };
  const rootObserver = new ResizeObserver(arrange);
  rootObserver.observe(root);

  let size = 0;
  let tall = 0;
  const observer = new ResizeObserver(() => {
    const box = field.getBoundingClientRect();
    const next = Math.floor(box.width);
    const nextTall = Math.floor(box.height);
    if (next > 0 && (next !== size || nextTall !== tall)) {
      size = next;
      tall = nextTall;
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
      rootObserver.disconnect();
      offChange();
      window.removeEventListener('keydown', onEscape);
      window.clearTimeout(toastTimer);
      offHint();
      sound.destroy();
      input.destroy();
      root.remove();
    },
  };
};
