import { soundToggle } from './controls.ts';
import { h, icon } from './dom.ts';
import type { IconName } from './icons.ts';
import type { SettingsStore } from './settings.ts';

/**
 * The expanded view's top bar (hidden during play, which has its own HUD)
 * and the settings dialog: sound, reduced motion (follow the device, or
 * force on/off) and a way back to the help.
 */
export type TopBar = { el: HTMLElement; destroy(): void };

export type TopBarOptions = { onHelp: () => void; canHelp: () => boolean; onPrivacy: () => void;
};

export const createTopBar = (settings: SettingsStore, options: TopBarOptions): TopBar => {
  const sound = soundToggle(settings);
  const dialog = settingsDialog(settings, options);
  const open = h(
    'button',
    { class: 'btn btn-chip', onClick: () => dialog.open(), attrs: { 'aria-haspopup': 'dialog' },
    },
    icon('sliders'),
    h('span', { class: 'btn-text', text: 'Settings' })
  );
  const el = h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'topbar-brand' }, icon('beaver'), h('span', { text: 'Beaver Breakaway' })),
    h('div', { class: 'topbar-tools' }, sound.el, open),
    dialog.el
  );
  return {
    el,
    destroy: () => {
      sound.destroy();
      dialog.destroy();
    },
  };
};

const settingsDialog = (settings: SettingsStore, options: TopBarOptions): { el: HTMLDialogElement; open(): void; destroy(): void } => {
  const sound = soundToggle(settings);
  // Each choice is a segment: an icon over one word; the full name is the radio's label for screen readers.
  const motionChoices: [string, boolean | null, IconName, string, string][] = [
    ['system', null, 'device', 'Auto', 'Match my device'],
    ['reduce', true, 'still', 'Less', 'Reduce motion'],
    ['full', false, 'motion', 'Full', 'Full motion'],
  ];
  const controlChoices: [string, 'auto' | 'joystick' | 'pad', IconName, string, string][] = [
    ['auto', 'auto', 'device', 'Auto', 'Automatic (by device)'],
    ['joystick', 'joystick', 'joystick', 'Stick', 'Joystick (drag to steer)'],
    ['pad', 'pad', 'dpad', 'Pad', 'Buttons (direction pad)'],
  ];
  const segment = (input: HTMLInputElement, name: IconName, word: string, said: string): HTMLLabelElement => {
    input.setAttribute('aria-label', said);
    return h('label', { class: 'choice', attrs: { title: said } }, input, icon(name), h('span', { text: word, attrs: { 'aria-hidden': 'true' } }));
  };
  const controlRadios = controlChoices.map(([value, setting, name, word, said]) => {
    const input = h('input', { attrs: { type: 'radio', name: 'bb-controls', value },
    });
    input.addEventListener('change', () => {
      if (input.checked) settings.set({ controls: setting });
    });
    return { input, setting, label: segment(input, name, word, said) };
  });
  const radios = motionChoices.map(([value, setting, name, word, said]) => {
    const input = h('input', { attrs: { type: 'radio', name: 'bb-motion', value },
    });
    input.addEventListener('change', () => {
      if (input.checked) settings.set({ reducedMotion: setting });
    });
    return { input, setting, label: segment(input, name, word, said) };
  });
  const performance = h('input', {
    attrs: {
      type: 'checkbox',
      'aria-label': 'Performance mode: lighter effects and 30 FPS from the next race',
    },
  });
  performance.addEventListener('change', () => settings.set({ performance: performance.checked }));
  const help = h(
    'button',
    {
      class: 'btn',
      onClick: () => {
        el.close();
        options.onHelp();
      },
    },
    icon('help'),
    h('span', { text: 'Rules' })
  );
  const privacy = h(
    'button',
    {
      class: 'btn',
      onClick: () => {
        el.close();
        options.onPrivacy();
      },
    },
    icon('lock'),
    h('span', { text: 'Privacy' })
  );
  const done = h('button', { class: 'btn btn-primary', onClick: () => el.close() }, icon('check'), h('span', { text: 'Done' }));
  const el = h(
    'dialog',
    { class: 'settings', attrs: { 'aria-labelledby': 'settings-title' } },
    h('h2', { id: 'settings-title', text: 'Settings' }),
    h(
      'label',
      { class: 'setting' },
      h('span', {
        class: 'setting-name',
        text: 'Performance mode (next race)',
      }),
      performance
    ),
    h('div', { class: 'setting' }, h('span', { class: 'setting-name' }, icon('soundOn'), h('span', { text: 'Sound' })), sound.el),
    h(
      'fieldset',
      { class: 'setting setting-motion' },
      h('legend', { class: 'setting-name' }, icon('motion'), h('span', { text: 'Motion' })),
      h('div', { class: 'segments' }, ...radios.map((r) => r.label))
    ),
    h(
      'fieldset',
      { class: 'setting setting-motion setting-controls' },
      h('legend', { class: 'setting-name' }, icon('hand'), h('span', { text: 'Touch controls' })),
      h('div', { class: 'segments' }, ...controlRadios.map((r) => r.label))
    ),
    h('p', { class: 'setting-note sr-only', text: 'Sound starts only after you press a button, and the game never needs it. Arrow keys and WASD always work.',
    }),
    h('div', { class: 'settings-actions' }, privacy, help, done)
  );
  const sync = (): void => {
    performance.checked = settings.get().performance;
    const current = settings.get().reducedMotion;
    for (const r of radios) r.input.checked = r.setting === current;
    const controls = settings.get().controls;
    for (const r of controlRadios) r.input.checked = r.setting === controls;
  };
  return {
    el,
    open: () => {
      sync();
      help.hidden = !options.canHelp();
      el.showModal();
      done.focus();
    },
    destroy: () => sound.destroy(),
  };
};
