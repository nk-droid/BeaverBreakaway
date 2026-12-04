import { TRAINING_RIVER } from '../../game/trainingRiver.ts';
import { h, icon, type Child } from '../dom.ts';
import type { ErrorInfo } from '../errors.ts';
import { describeMap, drawMapPreview, practiceMap, practiceTag } from '../map-preview.ts';
import { restingHauler } from './loading.ts';
import { pageClass, type View } from './view.ts';

/** Recoverable-error screens (the loading card is in loading.ts). */

export type ErrorActions = {
  retry(): void;
  back(): void;
  signIn(): void;
  practice(): void;
  /** Practice bootstrap's practiceAlternative; resolves false when it can't be opened. */
  practiceAlternative(): Promise<boolean>;
  /** Practice the bundled training river (on the device, never ranked). */
  practiceTraining(): void;
};

/** One screen per error kind (data-kind), each with the actions that can actually help. */
export const errorView = (info: ErrorInfo, actions: ErrorActions, canGoBack: boolean, extra: HTMLElement | null = null): View => {
  const buttons: Child[] = [];
  let primary: HTMLButtonElement | null = null;
  const add = (button: HTMLButtonElement): void => {
    primary ??= button;
    buttons.push(button);
  };
  if (info.alternative) {
    // Short visible labels; the hidden words say which river each button plays.
    const label = h('span', { text: info.alternative.title });
    const button = h('button', { class: 'btn btn-primary' }, icon('leaf'), h('span', { class: 'sr-only', text: 'Practice ' }), label);
    button.addEventListener('click', () => {
      button.setAttribute('aria-busy', 'true');
      label.textContent = 'Opening…';
      void actions.practiceAlternative().then((ok) => {
        button.removeAttribute('aria-busy');
        if (!ok) label.textContent = 'Couldn’t open it';
      });
    });
    add(button);
  }
  // The training river is always available, so a post without a daily is never a dead end.
  if (info.training) {
    const first = buttons.length === 0;
    add(
      first
        ? h('button', { class: 'btn btn-primary', onClick: () => actions.practiceTraining() }, icon('leaf'), h('span', { text: 'Practice' }), h('span', { class: 'sr-only', text: ' on the training river' }))
        : h('button', { class: 'btn', onClick: () => actions.practiceTraining() }, icon('leaf'), h('span', { class: 'sr-only', text: 'Practice on the ' }), h('span', { text: 'Training river' }))
    );
  }
  if (info.signIn) add(h('button', { class: 'btn btn-primary', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: 'Sign in' })));
  if (info.retry) add(h('button', { class: `btn ${buttons.length === 0 ? 'btn-primary' : ''}`.trim(), onClick: () => actions.retry() }, icon('refresh'), h('span', { text: 'Try again' })));
  if (info.practice && canGoBack) add(h('button', { class: 'btn', onClick: () => actions.practice() }, icon('leaf'), h('span', { text: 'Practice' })));
  if (canGoBack) add(h('button', { class: 'btn', onClick: () => actions.back() }, icon('back'), h('span', { text: 'Back' })));
  if (extra) buttons.push(extra);
  let preview: HTMLElement | null = null;
  if (info.training) {
    // The preview shows what the primary button plays: the past day when one is
    // offered (the training river stands in until its map arrives).
    const canvas = h('canvas', { class: 'map-preview', role: 'img', label: 'The training river map' });
    const caption = h('span', { text: 'Training river' });
    drawMapPreview(canvas, TRAINING_RIVER, 132, { showStart: true });
    preview = h('figure', { class: 'error-preview' }, canvas, h('figcaption', {}, icon('leaf'), caption));
    if (info.alternative) {
      void practiceMap(info.alternative.dayKey).then((manifest) => {
        if (!manifest) return;
        caption.textContent = practiceTag(manifest.dayKey);
        canvas.setAttribute('aria-label', describeMap(manifest));
        drawMapPreview(canvas, manifest, 132, { showStart: true });
      });
    }
  }
  // A load that failed keeps the loading card's look: the beaver, resting with its logs.
  const hauler = info.kind === 'bootstrap' || info.kind === 'assets' ? restingHauler() : null;
  const art = hauler ? h('div', { class: 'error-hauler' }, hauler, h('span', { class: 'error-badge' }, icon('alert'))) : null;
  const el = h(
    'section',
    { class: pageClass('error'), role: info.training ? 'region' : 'alert', data: { kind: info.kind }, attrs: { 'aria-labelledby': 'error-title' } },
    preview ?? art ?? h('div', { class: 'error-icon' }, icon(info.kind === 'auth' ? 'signIn' : info.kind === 'closed' ? 'clock' : 'alert')),
    h('h1', { id: 'error-title', text: info.title }),
    h('p', { class: 'error-message', text: info.message }),
    h('div', { class: 'error-actions' }, ...buttons)
  );
  return { el, focus: primary };
};
