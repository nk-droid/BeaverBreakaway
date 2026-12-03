import type { LeaderboardResponse } from '../../../shared/contracts/api.ts';
import { isApiRequestError } from '../api.ts';
import { h, icon } from '../dom.ts';
import { plural } from '../format.ts';
import type { MountLeaderboard } from '../session.ts';

/**
 * Placeholder leaderboard (A60 owns the finished screen): one page of shared
 * ranks from GET /api/leaderboard, the caller's own row marked with text,
 * pagination and a refresh state. No percentiles, no invented rows.
 */
export const mountLeaderboard: MountLeaderboard = (container, context, actions) => {
  const body = h('div', { class: 'board-body', attrs: { 'aria-live': 'polite' } });
  const back = h('button', { class: 'btn', onClick: () => actions.back() }, icon('back'), h('span', { text: 'Back' }));
  const refresh = h('button', { class: 'btn', onClick: () => void load(page) }, icon('refresh'), h('span', { text: 'Refresh' }));
  const el = h(
    'section',
    { class: 'page page-board', attrs: { 'aria-labelledby': 'board-title' } },
    h('div', { class: 'board-head' }, h('h1', { id: 'board-title' }, icon('podium'), h('span', { text: 'Today’s rankings' }))),
    body,
    h('div', { class: 'board-actions' }, back, refresh)
  );
  container.replaceChildren(el);
  back.focus();

  let page = 1;
  let alive = true;
  const controller = new AbortController();

  const render = (data: LeaderboardResponse): void => {
    const rows = data.rows.map((row) =>
      h(
        'li',
        { class: 'board-row', data: { me: String(row.isMe) } },
        h('span', { class: 'board-rank', text: `#${row.rank}` }),
        h('span', { class: 'board-name', text: row.isMe ? `${row.displayName} (you)` : row.displayName }),
        h('span', { class: 'board-score', text: plural(row.score, 'log') })
      )
    );
    const pager = h(
      'div',
      { class: 'board-pager' },
      h('button', { class: 'btn', onClick: () => void load(page - 1), ...(page <= 1 ? { attrs: { disabled: '' } } : {}) }, h('span', { text: 'Previous' })),
      h('span', { text: `Page ${data.page} of ${Math.max(1, data.pages)}` }),
      h('button', { class: 'btn', onClick: () => void load(page + 1), ...(page >= data.pages ? { attrs: { disabled: '' } } : {}) }, h('span', { text: 'Next' }))
    );
    body.replaceChildren(
      h('p', { class: 'board-meta', text: `${plural(data.participants, 'player')} · ties share a rank${data.me ? ` · you: #${data.me.rank} with ${plural(data.me.score, 'log')}` : ''}` }),
      rows.length > 0 ? h('ol', { class: 'board-rows' }, ...rows) : h('p', { text: 'No verified runs yet today. Be the first to bank!' })
    );
    if (data.pages > 1) body.append(pager);
  };

  const load = async (next: number): Promise<void> => {
    page = Math.max(1, next);
    body.dataset.state = 'loading';
    body.replaceChildren(h('p', { role: 'status', text: 'Loading rankings…' }));
    try {
      const data = await context.api.leaderboard({ page }, { signal: controller.signal });
      if (!alive) return;
      body.dataset.state = 'ready';
      render(data);
    } catch (error) {
      if (!alive) return;
      body.dataset.state = 'error';
      const missing = isApiRequestError(error) && error.status === 404;
      body.replaceChildren(
        h('p', { class: 'board-error' }, icon('alert'), h('span', { text: missing ? 'Rankings aren’t available yet.' : 'Couldn’t load the rankings. Try refreshing.' }))
      );
    }
  };
  void load(1);

  return {
    destroy: () => {
      alive = false;
      controller.abort();
      el.remove();
    },
  };
};
