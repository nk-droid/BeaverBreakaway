import type { ArchiveEntry, ArchiveResponse, LeaderboardResponse } from '../../../shared/contracts/api.ts';
import type { CompetitionState } from '../../../shared/contracts/time.ts';
import type { DailyManifest } from '../../../shared/contracts/manifest.ts';
import { isApiRequestError } from '../api.ts';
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
 */

const STATE_TEXT: Readonly<Record<CompetitionState, string>> = {
  SCHEDULED: 'Not open yet',
  OPEN: 'Open · ranked',
  GRACE: 'Closing',
  FINAL: 'Final',
  VOID: 'Void · not ranked',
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
    h('div', { class: 'board-head' }, h('h1', { id: 'board-title' }, icon('podium'), h('span', { text: 'Leaderboard' })), h('div', { class: 'board-tabs', role: 'tablist' }, todayTab, archiveTab)),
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
        { class: 'board-row', data: { me: String(row.isMe), tied: String(tied), podium: String(row.rank <= 3) } },
        h('span', { class: 'board-rank' }, h('b', { text: String(row.rank) }), tied ? h('span', { class: 'board-tied', text: 'tied' }) : null),
        h('span', { class: 'board-name', text: row.displayName }, row.isMe ? h('span', { class: 'board-you', text: 'You' }) : null),
        h('span', { class: 'board-score' }, h('b', { text: String(row.score) }), h('span', { text: row.score === 1 ? ' log' : ' logs' }))
      );
    });
    const me = data.me;
    const signedIn = boot?.player.signedIn === true;
    const meLine = me
      ? h('p', { class: 'board-me', data: { state: 'ranked' } }, icon('trophy'), h('span', { text: `You: rank ${me.rank} of ${data.participants} with ${plural(me.score, 'log')}` }))
      : signedIn
        ? h('p', { class: 'board-me', data: { state: 'none' } }, icon('leaf'), h('span', { text: data.competition === 'OPEN' ? 'Not ranked yet today. Play a ranked run to join.' : 'You have no ranked run on this day.' }))
        : h(
            'p',
            { class: 'board-me', data: { state: 'guest' } },
            icon('signIn'),
            h('span', { text: 'Sign in to Reddit to be ranked.' }),
            h('button', { class: 'btn btn-quiet', onClick: () => actions.signIn() }, h('span', { text: 'Sign in' }))
          );
    const freshness = h(
      'p',
      { class: 'board-fresh', data: { stale: String(stale) } },
      icon(stale ? 'alert' : 'clock'),
      h('span', { text: stale ? `Offline · showing rankings from ${timeOf(entry.at)}` : `Updated ${timeOf(entry.at)}` })
    );
    const pager =
      data.pages > 1
        ? h(
            'div',
            { class: 'board-pager' },
            h('button', { class: 'btn', onClick: () => void load(page - 1), ...(data.page <= 1 ? { attrs: { disabled: '' } } : {}) }, icon('back'), h('span', { text: 'Previous' })),
            h('span', { class: 'board-page', text: `Page ${data.page} of ${data.pages}` }),
            h('button', { class: 'btn', onClick: () => void load(page + 1), ...(data.page >= data.pages ? { attrs: { disabled: '' } } : {}) }, h('span', { text: 'Next' }))
          )
        : null;
    const viewingToday = day === null;
    const dayLinks = h(
      'div',
      { class: 'board-days' },
      !viewingToday ? h('button', { class: 'btn btn-quiet', onClick: () => void switchDay(null) }, icon('back'), h('span', { text: 'Back to today' })) : null,
      data.previousDay ? h('button', { class: 'btn btn-quiet', onClick: () => void switchDay(data.previousDay) }, icon('calendar'), h('span', { text: `${viewingToday ? 'Yesterday’s' : 'Earlier'} results (${formatDay(data.previousDay)})` })) : null
    );
    const refresh = h('button', { class: 'btn', onClick: () => void load(page, true) }, icon('refresh'), h('span', { text: 'Refresh' }));
    fill(
      panel,
      h(
        'div',
        { class: 'board-summary' },
        h('p', { class: 'board-day' }, icon('calendar'), h('span', { text: `${formatDay(data.dayKey)}${title ? ` · ${title}` : ''}` }), h('span', { class: 'board-state', data: { state: data.competition }, text: STATE_TEXT[data.competition] ?? '' })),
        h('p', { class: 'board-count' }, icon('users'), h('span', { text: `${plural(data.participants, 'player')} · ties share a rank` }))
      ),
      meLine,
      rows.length > 0
        ? h('ol', { class: 'board-rows', attrs: { 'aria-label': `Rankings for ${formatDay(data.dayKey)}` } }, ...rows)
        : h('p', { class: 'board-empty', text: data.competition === 'OPEN' ? 'No verified runs yet today. Be the first to bank!' : 'Nobody was ranked on this day.' }),
      pager,
      h('div', { class: 'board-foot' }, freshness, refresh),
      dayLinks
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
        h('p', { class: 'board-error' }, icon('alert'), h('span', { text: offline ? 'You seem to be offline. Rankings will load when the connection is back.' : isApiRequestError(error) && error.kind === 'api' ? error.message : 'Couldn’t load the rankings.' })),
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
      ? h('button', { class: 'btn' }, icon('leaf'), h('span', { text: isToday ? 'Practice' : 'Practice this day' }))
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
        ? h('button', { class: 'btn btn-quiet', onClick: () => { if (entry.postId && !openPost(entry.postId)) setText(note, 'Open the daily post from the subreddit to see it.'); } }, h('span', { text: 'Open its post' }))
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
      { class: 'archive-entry', data: { playable: String(entry.playable), state: entry.competition } },
      h('div', { class: 'archive-thumb-wrap' }, thumb, entry.playable ? null : h('span', { class: 'archive-thumb-x' }, icon('alert'))),
      h(
        'div',
        { class: 'archive-info' },
        h('p', { class: 'archive-day', text: `${isToday ? 'Today' : formatDay(entry.dayKey)} · Daily #${entry.dailyNumber}` }),
        h('h3', { text: entry.title }),
        h('p', { class: 'archive-status' }, h('span', { class: 'board-state', data: { state: entry.competition }, text: STATE_TEXT[entry.competition] ?? '' }), h('span', { text: entry.myBest !== null ? `Your best: ${plural(entry.myBest, 'log')}` : 'No ranked run from you' })),
        entry.playable ? null : h('p', { class: 'archive-reason' }, icon('alert'), h('span', { text: `${entry.unavailableReason ?? 'This day can’t be played.'} It can’t be opened here.` })),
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
      h('p', { class: 'board-count' }, icon('calendar'), h('span', { text: 'Every day keeps its own map. Past days are practice only.' })),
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
