import type { BootstrapResponse } from '../../shared/contracts/api.ts';
import { h, icon } from '../shell/dom.ts';

/**
 * The only moderator code in the player bundle: a button shown when
 * bootstrap says the viewer moderates this subreddit. The tools load on
 * demand (a separate chunk players never download), and the server checks
 * moderator authority on every request regardless of this button.
 */
export const moderatorEntry = (boot: BootstrapResponse): HTMLButtonElement | null => {
  if (!boot.player.isModerator || !boot.features.moderator) return null;
  const label = h('span', { text: 'Moderator tools' });
  const button = h('button', { class: 'btn mod-entry', data: { testid: 'mod-entry' } }, icon('sliders'), label);
  button.addEventListener('click', () => {
    button.disabled = true;
    label.textContent = 'Opening…';
    import('./panel.ts')
      .then(({ openModeratorPanel }) => openModeratorPanel({ opener: button }))
      .catch(() => {
        label.textContent = 'Moderator tools failed to load. Try again';
      })
      .finally(() => {
        button.disabled = false;
        if (label.textContent === 'Opening…') label.textContent = 'Moderator tools';
      });
  });
  return button;
};
