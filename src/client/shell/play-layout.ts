import { buildHintLabel, type BuildHint, type InputController } from '../input/controller.ts';
import { PAD_CENTRE, PAD_LABELS, padCellFor } from '../input/pad.ts';
import { modeBadge, soundToggle, type BadgeMode } from './controls.ts';
import { controlScheme, controlsOverride, currentEnv, deviceClass, playLayout } from './device.ts';
import { h, icon, setText } from './dom.ts';
import type { PlayMode } from './format.ts';
import { counter, pop } from './motion.ts';
import type { HudController, HudState, HudToast } from './session.ts';
import type { SettingsStore } from './settings.ts';

/** D-047: keyboard-only desktop; full-viewport touch map with faint controls.
 * Resizing changes the view, never the round or its input bindings. */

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
  /** The HUD's badge when it differs from the mode (a guest's live race, D-046). */
  badge?: BadgeMode;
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

/** A HUD stat: an icon and a number. The word is for screen readers (and the tooltip). */
const stat = (name: string, iconName: 'clock' | 'lodge' | 'log', label: string): { el: HTMLElement; value: HTMLElement } => {
  const value = h('b', { class: 'hud-value' });
  const el = h('div', { class: 'hud-stat', data: { stat: name }, attrs: { title: label } }, icon(iconName), h('span', { class: 'hud-label', text: label }), value);
  return { el, value };
};

export const createPlayStage = (options: PlayStageOptions): PlayStage => {
  const { input, settings } = options;
  const time = stat('time', 'clock', 'Time');
  const banked = stat('banked', 'lodge', 'Banked');
  const carried = stat('carried', 'log', 'Carrying');
  // The train as pips under the count, one per log of capacity.
  const pips = h('span', { class: 'hud-pips', attrs: { 'aria-hidden': 'true' } });
  carried.el.append(pips);
  const homeChip = h('div', { class: 'hud-home', hidden: true }, icon('lodge'), h('span', { text: 'Head home!' }));
  const live = h('div', { class: 'sr-only', role: 'status', attrs: { 'aria-live': 'polite' } });
  const toast = h('div', { class: 'play-toast', attrs: { 'aria-hidden': 'true' } });
  const sound = soundToggle(settings, true);
  const end = options.onEnd
    ? h('button', { class: 'btn btn-chip end-btn', label: 'End practice round', onClick: () => options.onEnd?.() }, icon('flag'), h('span', { class: 'btn-text', text: 'End' }))
    : null;
  const pauseText = h('span', { class: 'btn-text', text: 'Pause' });
  const pause = options.onPause
    ? h('button', { class: 'btn btn-chip pause-btn', label: 'Pause', attrs: { 'aria-pressed': 'false' } }, icon('pause'), pauseText)
    : null;

  const hudEl = h(
    'header',
    { class: 'play-hud', label: 'Round status' },
    h('div', { class: 'hud-stats' }, time.el, banked.el, carried.el),
    h('div', { class: 'hud-tools' }, modeBadge(options.badge ?? options.mode), sound.el)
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
          { class: 'stick-zone', role: 'button', label: 'Joystick: drag to steer, double-tap to build a bridge', attrs: { tabindex: '0' } },
          base,
          h('span', { class: 'stick-hint' }, icon('hand'), h('span', { text: 'Drag · Double-tap build' }))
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
  const buildButton = scheme !== 'pad' ? null : h('button', { class: 'build-btn' }, icon('bridge'), buildLabel, buildDetail);

  const root = h(
    'div',
    { class: 'play', data: { mode: options.mode, device, controls: scheme, arrange: 'side' } },
    hudEl,
    h('div', { class: 'play-field-cell' }, field),
    scheme === 'keyboard' ? null : h('div', { class: 'play-side play-left' }, stickZone, pad),
    scheme === 'pad' ? h('div', { class: 'play-side play-right' }, buildButton) : null,
    pause || end ? h('div', { class: 'play-tools' }, pause, end) : null,
    live
  );

  const stickBuild = h('span', { class: 'stick-build-hint', attrs: { 'aria-hidden': 'true' } });
  stickZone?.append(stickBuild);
  const renderHint = (hint: BuildHint): void => {
    const { label, detail, said, icon: detailIcon } = buildHintLabel(hint);
    if (stickZone) {
      stickZone.dataset.build = hint.kind;
      stickZone.setAttribute('aria-label', `Joystick: drag to steer, double-tap to build. ${label}: ${said}`);
      stickBuild.replaceChildren(icon(detailIcon ?? 'bridge'), hint.kind === 'building' ? label : detail);
      stickBuild.hidden = hint.kind === 'none';
    }
    if (!buildButton) return;
    setText(buildLabel, label);
    buildDetail.replaceChildren(...(detailIcon ? [icon(detailIcon)] : []), detail);
    buildDetail.hidden = detail === '' && detailIcon === null;
    buildButton.dataset.state = hint.kind;
    buildButton.setAttribute('aria-label', `${label}: ${said}`);
  };
  renderHint(input.buildHint);
  const offHint = input.onBuildHint(renderHint);
  input.attach({ window, stickZone, pad, buildButton });
  // The pad mirrors whatever is steering: its own buttons, or held keys.
  const offChange = input.onChange(() => {
    if (!pad) return;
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
    h('b', {}, icon('pause'), h('span', { text: 'Paused' })),
    h('button', { class: 'btn btn-primary', onClick: () => togglePause(false) }, icon('play'), h('span', { text: 'Resume' }))
  );
  const togglePause = (want: boolean): void => {
    if (!options.onPause) return;
    paused = options.onPause(want);
    root.dataset.paused = String(paused);
    pause?.setAttribute('aria-pressed', String(paused));
    pause?.setAttribute('aria-label', paused ? 'Resume' : 'Pause');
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
      if (size > 0) input.reset();
      size = next;
      tall = nextTall;
      root.style.setProperty('--field-px', `${size}px`);
      options.onResize?.(size);
    }
  });
  observer.observe(field);

  const state: HudState = { score: 0, carried: 0, capacity: 12, timeLeftMs: 60_000, returnHome: false };
  let toastTimer = 0;
  // The banked count ticks up to each deposit; the carried count and the final seconds pop as they change.
  const showBanked = counter(banked.value);
  let shownCarried = -1;
  let shownCapacity = -1;
  let shownClock = '';
  let shownWarn = '';
  let shownLeft = '';
  let shownFull = '';
  let shownHome = false;
  const hud: HudController = {
    update: (patch) => {
      Object.assign(state, patch);
      const clock = formatClock(state.timeLeftMs);
      if (clock !== shownClock) {
        if (shownClock !== '' && state.timeLeftMs <= 10_000 && state.timeLeftMs > 0) pop(time.value, 1.18, 320);
        shownClock = clock;
        setText(time.value, clock);
      }
      const warn = String(state.timeLeftMs <= 10_000);
      if (warn !== shownWarn) {
        shownWarn = warn;
        time.el.dataset.warn = warn;
      }
      // The clock face empties with the minute (a timer ring around the icon).
      const left = Math.max(0, Math.min(1, state.timeLeftMs / 60_000)).toFixed(2);
      if (left !== shownLeft) {
        shownLeft = left;
        time.el.style.setProperty('--left', left);
      }
      showBanked(state.score);
      if (state.capacity !== shownCapacity) {
        shownCapacity = state.capacity;
        pips.replaceChildren(...Array.from({ length: state.capacity }, (_, i) => {
          const pip = h('i');
          pip.classList.toggle('is-on', i < state.carried);
          return pip;
        }));
      }
      if (state.carried !== shownCarried) {
        if (shownCarried >= 0 && state.carried > shownCarried) pop(carried.value);
        shownCarried = state.carried;
        setText(carried.value, `${state.carried}/${state.capacity}`);
        const full = String(state.carried >= state.capacity);
        if (full !== shownFull) {
          shownFull = full;
          carried.el.dataset.full = full;
        }
        const nodes = pips.children;
        for (let i = 0; i < nodes.length; i += 1) {
          nodes[i]!.classList.toggle('is-on', i < state.carried);
        }
      }
      if (state.returnHome !== shownHome) {
        shownHome = state.returnHome;
        homeChip.hidden = !shownHome;
      }
    },
    announce: (text, visual?: HudToast | null) => {
      live.textContent = text;
      if (visual === null) return;
      toast.replaceChildren(...(visual ? [icon(visual.icon), h('span', { text: visual.text })] : [text]));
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
