import { h, icon, type Child } from '../dom.ts';
import type { ErrorInfo } from '../errors.ts';
import { pageClass, type View } from './view.ts';

/** Loading and recoverable-error screens. */

export const loadingView = (text = 'Loading today’s river…'): View => {
  const el = h(
    'section',
    { class: pageClass('loading'), attrs: { 'aria-busy': 'true' } },
    h('div', { class: 'loading-mark' }, icon('beaver')),
    h('div', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
    h('p', { role: 'status', text })
  );
  return { el };
};

export type ErrorActions = {
  retry(): void;
  back(): void;
  signIn(): void;
  practice(): void;
  /** Practice bootstrap's practiceAlternative; resolves false when it can't be opened. */
  practiceAlternative(): Promise<boolean>;
};

/** One screen per error kind (data-kind), each with the actions that can actually help. */
export const errorView = (info: ErrorInfo, actions: ErrorActions, canGoBack: boolean): View => {
  const buttons: Child[] = [];
  let primary: HTMLButtonElement | null = null;
  const add = (button: HTMLButtonElement): void => {
    primary ??= button;
    buttons.push(button);
  };
  if (info.alternative) {
    const label = h('span', { text: `Practice “${info.alternative.title}”` });
    const button = h('button', { class: 'btn btn-primary' }, icon('leaf'), label);
    button.addEventListener('click', () => {
      button.setAttribute('aria-busy', 'true');
      label.textContent = 'Opening…';
      void actions.practiceAlternative().then((ok) => {
        button.removeAttribute('aria-busy');
        if (!ok) label.textContent = 'That challenge couldn’t be opened';
      });
    });
    add(button);
  }
  if (info.signIn) add(h('button', { class: 'btn btn-primary', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: 'Sign in' })));
  if (info.retry) add(h('button', { class: `btn ${buttons.length === 0 ? 'btn-primary' : ''}`.trim(), onClick: () => actions.retry() }, icon('refresh'), h('span', { text: 'Try again' })));
  if (info.practice && canGoBack) add(h('button', { class: 'btn', onClick: () => actions.practice() }, icon('leaf'), h('span', { text: 'Practice instead' })));
  if (canGoBack) add(h('button', { class: 'btn', onClick: () => actions.back() }, icon('back'), h('span', { text: 'Back' })));
  const el = h(
    'section',
    { class: pageClass('error'), role: 'alert', data: { kind: info.kind }, attrs: { 'aria-labelledby': 'error-title' } },
    h('div', { class: 'error-icon' }, icon(info.kind === 'auth' ? 'signIn' : info.kind === 'closed' ? 'clock' : 'alert')),
    h('h1', { id: 'error-title', text: info.title }),
    h('p', { class: 'error-message', text: info.message }),
    h('div', { class: 'error-actions' }, ...buttons)
  );
  return { el, focus: primary };
};
