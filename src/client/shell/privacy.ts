import type { ApiClient } from './api.ts';
import { isApiRequestError } from './api.ts';
import { h, icon } from './dom.ts';
import type { IconName } from './icons.ts';

/**
 * The privacy page (BACKEND "Privacy and failure handling"): what is
 * stored, for how long, and deletion with explicit confirmation. The
 * retention windows and the records deletion keeps on purpose are the
 * server's (contracts/storage.ts Retention, D-027, D-028).
 */

export type PrivacyOptions = {
  api: ApiClient;
  signedIn: () => boolean;
  signIn: () => void;
  /** Called once the server reports nothing left to delete. */
  onDeleted: () => void;
};

const MAX_DELETE_STEPS = 30;

const list = (items: string[]): HTMLUListElement => h('ul', { class: 'privacy-list' }, ...items.map((text) => h('li', { text })));

/** One stored item: an icon, what it is and why, and how long it is kept as a tag. */
const stored = (name: IconName, what: string, why: string, kept: string): HTMLLIElement =>
  h(
    'li',
    { class: 'privacy-item' },
    icon(name),
    h('span', { class: 'privacy-what' }, h('b', { text: what }), why ? h('span', { text: ` ${why}` }) : null),
    kept ? h('span', { class: 'privacy-kept' }, icon('hourglass'), h('span', { text: kept })) : null
  );

export const openPrivacyDialog = (options: PrivacyOptions): HTMLDialogElement => {
  const status = h('p', { class: 'privacy-status', role: 'status' });
  const confirmInput = h('input', {
    class: 'privacy-confirm',
    attrs: { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-describedby': 'privacy-confirm-help' },
  });
  const deleteNow = h('button', { class: 'btn btn-danger', attrs: { disabled: '' } }, icon('alert'), h('span', { text: 'Delete my data' }));
  const cancel = h('button', { class: 'btn' }, h('span', { text: 'Cancel' }));
  const confirmPanel = h(
    'div',
    { class: 'privacy-confirm-panel', hidden: true },
    h('label', { attrs: { for: 'privacy-confirm-field' } }, h('b', { text: 'Type DELETE to confirm.' })),
    h('p', { id: 'privacy-confirm-help', class: 'privacy-note', text: 'This removes your rankings, bests, streak and saved replays. It cannot be undone.' }),
    confirmInput,
    h('div', { class: 'privacy-actions' }, deleteNow, cancel)
  );
  confirmInput.id = 'privacy-confirm-field';
  const start = h('button', { class: 'btn btn-danger-quiet' }, icon('alert'), h('span', { text: 'Delete my data…' }));
  const signIn = h('button', { class: 'btn', onClick: () => options.signIn() }, icon('signIn'), h('span', { text: 'Sign in to delete your data' }));
  const close = h('button', { class: 'btn btn-primary' }, icon('check'), h('span', { text: 'Done' }));

  const dialog = h(
    'dialog',
    { class: 'settings privacy', attrs: { 'aria-labelledby': 'privacy-title' } },
    h('h2', { id: 'privacy-title', text: 'Privacy and your data' }),
    h('div', { class: 'privacy-body' },
      h('h3', { text: 'What is stored' }),
      h(
        'ul',
        { class: 'privacy-items' },
        stored('user', 'Your Reddit user ID,', 'only to rank your runs, keep your streak and let moderators review a day’s rankings. Names are looked up when shown, not copied.', ''),
        stored('star', 'Your best verified score and place each day', '', '30 days after the day closes'),
        stored('flame', 'The days you played,', 'for your streak', '180 days after your last activity'),
        stored('play', 'One replay of an improved best,', 'to check fair play', '7 days'),
        stored('clock', 'Each ranked round’s record', '(times, transcript hash, result)', '24 hours')
      ),
      h('p', { class: 'privacy-note' }, icon('device'), h('span', { text: 'On this device only: your settings, and your last ranked round until the server confirms it. Practice rounds are never sent anywhere.' })),
      h(
        'p',
        { class: 'privacy-note' },
        icon('user'),
        h('span', {
          text: 'Racing live without signing in: a one-way code made from Reddit’s visitor ID (never the ID itself), a made-up name and your inputs for each race, kept 2 days. Guest races are never ranked, and nothing links them to an account.',
        })
      ),
      h('h3', { text: 'Deleting your data' }),
      h('p', { text: 'Deletion removes your daily bests, ranking entries, streak days, saved replays, any active round and your profile. A few records are kept on purpose:' }),
      list([
        'Moderator exclusions, until 30 days after that day closes, so deleting can’t undo a moderation decision.',
        'Rate-limit counters, for up to 10 minutes.',
        'Finished round records, for up to 24 hours. They are not indexed by player.',
      ]),
      options.signedIn() ? start : signIn,
      confirmPanel,
      status
    ),
    h('div', { class: 'settings-actions' }, close)
  );

  let busy = false;
  const setBusy = (on: boolean): void => {
    busy = on;
    confirmInput.disabled = on;
    cancel.disabled = on;
    deleteNow.disabled = on || confirmInput.value.trim() !== 'DELETE';
  };
  start.addEventListener('click', () => {
    start.hidden = true;
    confirmPanel.hidden = false;
    confirmInput.focus();
  });
  cancel.addEventListener('click', () => {
    confirmPanel.hidden = true;
    start.hidden = false;
    confirmInput.value = '';
    status.textContent = '';
    start.focus();
  });
  confirmInput.addEventListener('input', () => setBusy(busy));
  deleteNow.addEventListener('click', () => {
    if (busy || confirmInput.value.trim() !== 'DELETE') return;
    setBusy(true);
    void (async () => {
      for (let step = 1; step <= MAX_DELETE_STEPS; step += 1) {
        status.dataset.tone = 'pending';
        status.textContent = step === 1 ? 'Deleting your data…' : `Still deleting: removed another batch (step ${step}).`;
        try {
          const result = await options.api.deleteProfile({ attempts: 3 });
          if (!result.pendingCleanup) {
            status.dataset.tone = 'done';
            status.textContent = 'Your data has been deleted. Rankings no longer include you.';
            confirmPanel.hidden = true;
            options.onDeleted();
            busy = false;
            close.focus();
            return;
          }
        } catch (error) {
          status.dataset.tone = 'error';
          status.textContent =
            isApiRequestError(error) && error.code === 'AUTH_REQUIRED'
              ? 'Sign in to Reddit to delete your data.'
              : `Deletion didn’t finish (${isApiRequestError(error) ? error.message : 'connection problem'}). Nothing is lost by trying again.`;
          setBusy(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 250));
      }
      status.dataset.tone = 'error';
      status.textContent = 'Deletion is still running. Try again in a moment to finish it.';
      setBusy(false);
    })();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
  return dialog;
};
