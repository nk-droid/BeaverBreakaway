import type { ArchiveEntry, ArchiveResponse, LeaderboardResponse } from '../../../shared/contracts/api.ts';
import type { CompetitionState } from '../../../shared/contracts/time.ts';
import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { isApiRequestError } from '../api.ts';
import { chip, medal } from '../chips.ts';
import { fill, h, icon, setText } from '../dom.ts';
import { formatDay, plural } from '../format.ts';
import { drawMapPreview } from '../map-preview.ts';
import { openPost } from '../platform.ts';
import type { MountLeaderboard } from '../session.ts';

/**
 * Rankings and the archive (GAMEPLAY "Screen requirements": Leaderboard,
 * Archive). Ranks are the server's shared competition ranks (1, 1, 3),
 * never a percentile; names are whatever the server sends (a neutral
 * "Unavailable player" for missing accounts). Past days open their own
 * frozen challenge as practice (D06); a day that can't run says why (D08).
 * The spec's screen machine has no Archive state, so it is a tab here.
 * Ranks are medals, counts are icon chips, and the explaining sentences
 * stay for screen readers (and as tooltips).
 */

const STATE_TEXT: Readonly<Record<CompetitionState, string>> = {
  SCHEDULED: 'Not open yet',
  OPEN: 'Open',
  GRACE: 'Closing',
  FINAL: 'Final',
  VOID: 'Void',
};

const timeOf = (ms: number): string => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

type Cached = { data: LeaderboardResponse; at: number };

export const mountLeaderboard: MountLeaderboard = (container, context, actions, initialTab = 'today') => {
  const { api, boot } = context;
  const controller = new AbortController();
  let alive = true;

  const todayTab = h('button', { class: 'board-tab', role: 'tab', attrs: { 'aria-selected': 'true', id: 'tab-today', 'aria-controls': 'board-panel' } }, icon('podium'), h('span', { text: 'Today' }));
  const archiveTab = h('button', { class: 'board-tab', role: 'tab', attrs: { 'aria-selected': 'false', id: 'tab-archive', 'aria-controls': 'board-panel' } }, icon('calendar'), h('span', { text: 'Past days' }));
  const panel = h('div', { class: 'board-panel', id: 'board-panel', role: 'tabpanel' });
  const back = h('button', { class: 'btn', onClick: () => actions.back() }, icon('back'), h('span', { text: 'Back' }));
  const el = h(
    'section',
    { class: 'page page-board', attrs: { 'aria-labelledby': 'board-title' } },
    h('div', { class: 'board-head' }, h('h1', { id: 'board-title', class: 'sign' }, icon('podium'), h('span', { text: 'Leaderboard' })), h('div', { class: 'board-tabs', role: 'tablist' }, todayTab, archiveTab)),
    panel,
    h('div', { class: 'board-actions' }, back)
  );
  container.replaceChildren(el);

  // ------------------------------------------------------------ rankings

  const cache = new Map<string, Cached>();
  let day: string | null = null;
  let page = 1;

  const renderBoard = (entry: Cached, stale: boolean): void => {
    const { data } = entry;
    const title = boot?.challenge && data.dayKey === boot.challenge.manifest.dayKey ? boot.challenge.manifest.title : null;
    const rows = data.rows.map((row, i) => {
      const tied = data.rows[i - 1]?.rank === row.rank || data.rows[i + 1]?.rank === row.rank;
      return h(
        'li',
        { class: 'board-row', data: { me: String(row.isMe), tied: String(tied), podium: String(row.rank <= 3), rank: String(row.rank) } },
        h('span', { class: 'board-rank' }, medal(row.rank, `Rank ${row.rank}${tied ? ', tied' : ''}`), tied ? h('span', { class: 'board-tied', text: 'tied', attrs: { 'aria-hidden': 'true' } }) : null),
        h('span', { class: 'board-name', text: row.displayName }, row.isMe ? h('span', { class: 'board-you', text: 'You' }) : null),
        h('span', { class: 'board-score' }, h('b', { text: String(row.score) }), icon('log'), h('span', { class: 'sr-only', text: row.score === 1 ? ' log' : ' logs' }))
      );
    });
    const me = data.me;
    const signedIn = boot?.player.signedIn === true;
    // The caller's own standing: medal, count and score; the sentence is for screen readers.
    const meLine = me
      ? h(
          'p',
          { class: 'board-me', data: { state: 'ranked' } },
          h('span', { class: 'board-you', text: 'You', attrs: { 'aria-hidden': 'true' } }),
          medal(me.rank, ''),
          h('span', { class: 'board-me-of', attrs: { 'aria-hidden': 'true' }, text: `of ${data.participants}` }),
          h('span', { class: 'board-me-score', attrs: { 'aria-hidden': 'true' } }, h('b', { text: String(me.score) }), icon('log')),
          h('span', { class: 'sr-only', text: `You: rank ${me.rank} of ${data.participants} with ${plural(me.score, 'log')}` })
        )
      : signedIn
        ? h(
            'p',
            { class: 'board-me', data: { state: 'none' } },
            icon('leaf'),
            h('span', { attrs: { 'aria-hidden': 'true' }, text: data.competition === 'OPEN' ? 'Not ranked yet' : 'No ranked run' }),
            h('span', { class: 'sr-only', text: data.competition === 'OPEN' ? 'Not ranked yet today. Play a ranked run to join.' : 'You have no ranked run on this day.' })
          )
        : h(
            'p',
            { class: 'board-me', data: { state: 'guest' } },
            h('button', { class: 'btn btn-quiet', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: 'Sign in to rank' }))
          );
    const freshness = h(
      'p',
      { class: 'board-fresh', data: { stale: String(stale) } },
      icon(stale ? 'offline' : 'clock'),
      h('span', { class: 'sr-only', text: stale ? 'Offline · showing rankings from ' : 'Updated ' }),
      h('span', { text: timeOf(entry.at) })
    );
    const pager =
      data.pages > 1
        ? h(
            'div',
            { class: 'board-pager' },
            h('button', { class: 'btn', onClick: () => void load(page - 1), attrs: { 'aria-label': 'Previous page', ...(data.page <= 1 ? { disabled: '' } : {}) } }, icon('back'), h('span', { text: 'Prev' })),
            h('span', { class: 'board-page' }, h('span', { attrs: { 'aria-hidden': 'true' }, text: `${data.page} / ${data.pages}` }), h('span', { class: 'sr-only', text: `Page ${data.page} of ${data.pages}` })),
            h('button', { class: 'btn board-next', onClick: () => void load(page + 1), attrs: { 'aria-label': 'Next page', ...(data.page >= data.pages ? { disabled: '' } : {}) } }, h('span', { text: 'Next' }), icon('back'))
          )
        : null;
    const viewingToday = day === null;
    const dayLinks = h(
      'div',
      { class: 'board-days' },
      !viewingToday ? h('button', { class: 'btn btn-quiet', onClick: () => void switchDay(null) }, icon('back'), h('span', { text: 'Today' })) : null,
      data.previousDay
        ? h(
            'button',
            { class: 'btn btn-quiet', attrs: { 'aria-label': `${viewingToday ? 'Yesterday’s' : 'Earlier'} results (${formatDay(data.previousDay)})` }, onClick: () => void switchDay(data.previousDay) },
            icon('calendar'),
            h('span', { text: viewingToday ? 'Yesterday' : formatDay(data.previousDay) })
          )
        : null
    );
    const refresh = h('button', { class: 'btn', onClick: () => void load(page, true) }, icon('refresh'), h('span', { text: 'Refresh' }));
    fill(
      panel,
      h(
        'div',
        { class: 'board-summary' },
        h('p', { class: 'board-day' }, icon('calendar'), h('span', { class: 'board-day-date', text: formatDay(data.dayKey) }), title ? h('span', { class: 'board-day-title', text: title }) : null, h('span', { class: 'board-state', data: { state: data.competition }, text: STATE_TEXT[data.competition] ?? '' })),
        h(
          'p',
          { class: 'board-count', attrs: { title: 'Ties share a rank' } },
          icon('users'),
          h('span', { class: 'sr-only', text: `${plural(data.participants, 'player')} · ties share a rank` }),
          h('b', { attrs: { 'aria-hidden': 'true' }, text: String(data.participants) })
        )
      ),
      meLine,
      rows.length > 0
        ? h('ol', { class: 'board-rows', attrs: { 'aria-label': `Rankings for ${formatDay(data.dayKey)}` } }, ...rows)
        : h('p', { class: 'board-empty' }, icon('trophy'), h('span', { text: data.competition === 'OPEN' ? 'No runs yet. Be the first!' : 'Nobody was ranked.' })),
      pager,
      h('div', { class: 'board-foot' }, freshness, h('div', { class: 'board-foot-actions' }, dayLinks, refresh))
    );
  };

  const load = async (next: number, fresh = false): Promise<void> => {
    page = Math.max(1, next);
    const key = `${day ?? 'today'}|${page}`;
    const cached = cache.get(key);
    if (cached && !fresh) renderBoard(cached, false);
    else panel.replaceChildren(h('p', { class: 'board-loading', role: 'status' }, h('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), h('span', { text: 'Loading rankings…' })));
    panel.dataset.state = 'loading';
    try {
      const data = await api.leaderboard({ page, ...(day ? { day } : {}) }, { signal: controller.signal });
      if (!alive) return;
      const entry = { data, at: Date.now() };
      cache.set(key, entry);
      panel.dataset.state = 'ready';
      renderBoard(entry, false);
    } catch (error) {
      if (!alive || (isApiRequestError(error) && error.kind === 'aborted')) return;
      panel.dataset.state = 'error';
      const previous = cache.get(key);
      if (previous) {
        renderBoard(previous, true);
        return;
      }
      const offline = isApiRequestError(error) && (error.kind === 'network' || error.kind === 'timeout');
      panel.replaceChildren(
        h('p', { class: 'board-error' }, icon(offline ? 'offline' : 'alert'), h('span', { text: offline ? 'Offline. Rankings load when you’re back.' : isApiRequestError(error) && error.kind === 'api' ? error.message : 'Couldn’t load the rankings.' })),
        h('button', { class: 'btn', onClick: () => void load(page, true) }, icon('refresh'), h('span', { text: 'Try again' }))
      );
    }
  };

  const switchDay = async (next: string | null): Promise<void> => {
    day = next;
    await load(1);
  };

  // ------------------------------------------------------------ archive

  let archive: ArchiveResponse | null = null;
  const manifests = new Map<string, DailyManifest>();

  const entryView = (entry: ArchiveEntry): HTMLElement => {
    const thumb = h('canvas', { class: 'map-preview archive-thumb', role: 'img', label: `Map of ${entry.title}` });
    const note = h('p', { class: 'archive-note', role: 'status' });
    const isToday = boot?.challenge?.manifest.dayKey === entry.dayKey;
    const practice = entry.playable
      ? h('button', { class: 'btn', attrs: { 'aria-label': isToday ? 'Practice' : `Practice ${formatDay(entry.dayKey)}` } }, icon('leaf'), h('span', { text: 'Practice' }))
      : null;
    const fetchManifest = async (): Promise<DailyManifest | null> => {
      const known = manifests.get(entry.dayKey);
      if (known) return known;
      try {
        const detail = await api.archiveChallenge(entry.dayKey, { signal: controller.signal, attempts: 2 });
        manifests.set(entry.dayKey, detail.manifest);
        return detail.manifest;
      } catch (error) {
        if (alive) setText(note, isApiRequestError(error) && error.kind === 'api' ? error.message : 'This day couldn’t be loaded right now.');
        return null;
      }
    };
    practice?.addEventListener('click', () => {
      practice.setAttribute('aria-busy', 'true');
      void fetchManifest().then((manifest) => {
        practice.removeAttribute('aria-busy');
        if (manifest && alive) actions.practice(manifest, `${manifest.title} (Daily #${manifest.dailyNumber})`);
      });
    });
    const open =
      entry.postId && !isToday
        ? h('button', { class: 'btn btn-quiet', onClick: () => { if (entry.postId && !openPost(entry.postId)) setText(note, 'Open it from the subreddit.'); } }, icon('share'), h('span', { text: 'Post' }))
        : null;
    if (entry.playable) {
      void fetchManifest().then((manifest) => {
        if (manifest && alive) drawMapPreview(thumb, manifest, 76, { showCosts: false });
      });
    } else {
      thumb.classList.add('is-unavailable');
    }
    return h(
      'li',
      { class: 'archive-entry', data: { playable: String(entry.playable), state: entry.competition, today: String(isToday) } },
      h('div', { class: 'archive-thumb-wrap' }, thumb, entry.playable ? null : h('span', { class: 'archive-thumb-x' }, icon('alert'))),
      h(
        'div',
        { class: 'archive-info' },
        h('p', { class: 'archive-day' }, h('span', { text: isToday ? 'Today' : formatDay(entry.dayKey) }), h('span', { class: 'day-num', text: `Daily #${entry.dailyNumber}` })),
        h('h3', { text: entry.title }),
        h(
          'p',
          { class: 'archive-status' },
          h('span', { class: 'board-state', data: { state: entry.competition }, text: STATE_TEXT[entry.competition] ?? '' }),
          entry.myBest !== null
            ? chip('star', String(entry.myBest), `Your best: ${plural(entry.myBest, 'log')}`, 'gold')
            : h('span', { class: 'sr-only', text: 'No ranked run from you' })
        ),
        entry.playable ? null : h('p', { class: 'archive-reason' }, icon('lock'), h('span', { text: entry.unavailableReason ?? 'This day can’t be played.' })),
        note,
        practice || open ? h('div', { class: 'archive-actions' }, practice, open) : null
      )
    );
  };

  const loadArchive = async (): Promise<void> => {
    if (archive) {
      renderArchive(archive);
      return;
    }
    panel.replaceChildren(h('p', { class: 'board-loading', role: 'status' }, h('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), h('span', { text: 'Loading past days…' })));
    try {
      archive = await api.archive({ signal: controller.signal });
      if (alive) renderArchive(archive);
    } catch (error) {
      if (!alive || (isApiRequestError(error) && error.kind === 'aborted')) return;
      panel.replaceChildren(
        h('p', { class: 'board-error' }, icon('alert'), h('span', { text: 'Couldn’t load past days.' })),
        h('button', { class: 'btn', onClick: () => void loadArchive() }, icon('refresh'), h('span', { text: 'Try again' }))
      );
    }
  };

  const renderArchive = (data: ArchiveResponse): void => {
    panel.dataset.state = 'archive';
    fill(
      panel,
      h('p', { class: 'board-count archive-intro' }, icon('leaf'), h('span', { attrs: { 'aria-hidden': 'true' }, text: 'Practice only' }), h('span', { class: 'sr-only', text: 'Every day keeps its own map. Past days are practice only.' })),
      data.entries.length > 0 ? h('ol', { class: 'archive-list' }, ...data.entries.map(entryView)) : h('p', { class: 'board-empty', text: 'No past days yet.' })
    );
  };

  // ------------------------------------------------------------ tabs

  const select = (tab: 'today' | 'archive'): void => {
    todayTab.setAttribute('aria-selected', String(tab === 'today'));
    archiveTab.setAttribute('aria-selected', String(tab === 'archive'));
    panel.setAttribute('aria-labelledby', tab === 'today' ? 'tab-today' : 'tab-archive');
    if (tab === 'today') void load(page);
    else void loadArchive();
  };
  todayTab.addEventListener('click', () => select('today'));
  archiveTab.addEventListener('click', () => select('archive'));
  select(initialTab);
  back.focus({ preventScroll: true });

  return {
    destroy: () => {
      alive = false;
      controller.abort();
      el.remove();
    },
  };
};
