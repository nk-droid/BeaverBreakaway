import type { LiveResultResponse } from '../../../shared/contracts/live.ts';
import { slotStyle } from '../../live/colours.ts';
import type { LiveLocalResult } from '../../live/runtime.ts';
import { chip, medal, ordinal } from '../chips.ts';
import { fill, h, icon, setText } from '../dom.ts';
import type { IconName } from '../icons.ts';
import { pageClass, type View } from './view.ts';

/**
 * Live match results (D-037). The device's own prediction shows at once,
 * stamped as being checked; the server's replay of everyone's stored inputs
 * replaces it as soon as it arrives and is the only truth (places, scores,
 * the daily best and rank). Places are medals, the columns are icons, each
 * beaver is its name (striped in its slot's colour, never a shape: D-044),
 * and every sentence stays for screen readers. A logged-out guest's own
 * results (D-046) carry a Guest chip and "Sign in to rank" instead of a
 * daily best or rank: the race is scored, never ranked.
 */

export type LiveResultsState = 'checking' | 'confirmed' | 'unconfirmed';
export type LiveResultsActions = { raceAgain(): void; leaderboard(): void; toLaunch(): void; signIn(): void };
export type LiveResultsOptions = { guest?: boolean };

type Row = { slot: number; place: number; name: string; score: number; bumps: number; logsLost: number; me: boolean };

/** A column head as an icon; its word is for screen readers and the tooltip. */
const col = (name: IconName | null, word: string): HTMLTableCellElement =>
  h('th', { attrs: { scope: 'col', title: word } }, name ? icon(name) : null, h('span', { class: name ? 'sr-only' : '', text: word }));

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A guest's standing line: a Guest chip and the way to rank, never a best or a rank. */
const guestStanding = (signIn: () => void): HTMLElement[] => {
  const said = 'Guest race: your score counts in this race but is not ranked. Sign in to rank.';
  const tag = chip('user', 'Guest', said, 'river', 'live-guest');
  tag.setAttribute('aria-hidden', 'true');
  return [
    h('span', { class: 'sr-only', text: said }),
    tag,
    h('button', { class: 'btn btn-quiet sign-in', onClick: () => signIn() }, icon('signIn'), h('span', { text: 'Sign in to rank' })),
  ];
};

export const liveResultsView = (
  local: LiveLocalResult,
  mySlot: number,
  title: string,
  actions: LiveResultsActions,
  options: LiveResultsOptions = {}
): View & { confirm(result: LiveResultResponse): void; fail(message: string): void } => {
  const guest = options.guest === true;
  const place = h('h1', { id: 'live-results-title' });
  const stampWord = h('b', { text: 'Checking' });
  const statusText = h('span', { class: 'result-status-text sr-only' });
  const status = h('p', { class: 'result-status', role: 'status' }, h('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), stampWord, statusText);
  const body = h('tbody');
  const standing = h('p', { class: 'result-standing live-standing', hidden: true });
  const again = h('button', { class: 'btn btn-primary live-again', attrs: { 'aria-label': 'Join next round' }, onClick: () => actions.raceAgain() }, icon('play'), h('span', { text: 'Race again' }));

  const el = h(
    'section',
    { class: pageClass('live-results'), attrs: { 'aria-labelledby': 'live-results-title' } },
    h(
      'div',
      { class: 'panel live-results-card' },
      h(
        'div',
        { class: 'results-head' },
        place,
        h('p', { class: 'results-day' }, h('span', { class: 'lobby-live' }, h('i', { class: 'live-dot', attrs: { 'aria-hidden': 'true' } }), h('span', { text: 'Live' })), h('span', { class: 'sr-only', text: ' race · ' }), h('span', { text: title }))
      ),
      status,
      h(
        'table',
        { class: 'live-table' },
        h('caption', { class: 'sr-only', text: 'Match standings' }),
        h('colgroup', {}, h('col', { class: 'live-col-place' }), h('col'), ...Array.from({ length: 3 }, () => h('col', { class: 'live-col-stat' }))),
        h('thead', {}, h('tr', {}, col(null, '#'), col('user', 'Beaver'), col('lodge', 'Banked'), col('bump', 'Bumps'), col('alert', 'Lost'))),
        body
      ),
      standing,
      h(
        'div',
        { class: 'results-actions' },
        again,
        h('button', { class: 'btn', attrs: { 'aria-label': 'Leaderboard' }, onClick: () => actions.leaderboard() }, icon('podium'), h('span', { text: 'Ranks' })),
        h('button', { class: 'btn', attrs: { 'aria-label': 'Back to the lodge' }, onClick: () => actions.toLaunch() }, icon('back'), h('span', { text: 'Back' }))
      )
    )
  );

  const showRows = (rows: Row[]): void => {
    body.replaceChildren(
      ...rows
        .slice()
        .sort((a, b) => a.place - b.place || a.slot - b.slot)
        .map((row) =>
          h(
            'tr',
            { data: { me: String(row.me), slot: String(row.slot) } },
            h('td', { class: 'live-place' }, medal(row.place, `Place ${row.place}`)),
            h(
              'td',
              { class: 'live-name', attrs: { style: slotStyle(row.slot) } },
              h('span', { class: 'live-name-content' }, h('span', { class: 'live-name-text', text: row.name }), row.me ? h('span', { class: 'lobby-you', text: 'you' }) : null)
            ),
            h('td', { class: 'live-score', text: String(row.score) }),
            h('td', { text: String(row.bumps) }),
            h('td', { text: String(row.logsLost) })
          )
        )
    );
    const mine = rows.find((row) => row.me);
    if (mine) {
      fill(place, medal(mine.place, ''), h('span', { attrs: { 'aria-hidden': 'true' }, text: `${ordinal(mine.place)} of ${rows.length}` }), h('span', { class: 'sr-only', text: `You placed ${ordinal(mine.place)} of ${rows.length}` }));
    } else setText(place, 'Race over');
  };

  showRows(local.standings.map((s) => ({ slot: s.slot, place: s.place, name: s.name, score: s.score, bumps: s.bumps, logsLost: s.logsLost, me: s.me })));
  if (guest) {
    // Nothing about a guest's standing waits for the server: it is never ranked.
    el.dataset.guest = 'true';
    fill(standing, ...guestStanding(() => actions.signIn()));
    standing.hidden = false;
  }
  el.dataset.state = 'checking';
  status.dataset.tone = 'pending';
  setText(statusText, 'Your device’s count. Checking with the server…');
  status.title = 'Your device’s count. Checking with the server…';

  return {
    el,
    focus: place,
    confirm: (result) => {
      if (el.dataset.state === 'confirmed') return;
      el.dataset.state = 'confirmed';
      status.dataset.tone = 'verified';
      status.querySelector('.spinner')?.remove();
      status.prepend(icon('check'));
      setText(stampWord, 'Verified');
      setText(statusText, 'Verified by the server from everyone’s inputs.');
      status.title = 'Verified by the server from everyone’s inputs.';
      showRows(result.standings.map((s) => ({ slot: s.slot, place: s.place, name: s.displayName, score: s.score, bumps: s.bumps, logsLost: s.logsLost, me: s.slot === mySlot })));
      const me = result.me;
      if (me?.guest === true && !guest) {
        el.dataset.guest = 'true';
        fill(standing, ...guestStanding(() => actions.signIn()));
        standing.hidden = false;
      } else if (me && !me.guest && !guest) {
        const bits = [`Your best today: ${plural(me.personalBest, 'log')}`];
        if (me.dailyRank !== null) bits.push(`rank ${me.dailyRank} of ${me.participants}`);
        fill(
          standing,
          h('span', { class: 'sr-only', text: bits.join(' · ') }),
          chip('star', String(me.personalBest), `Your best today: ${plural(me.personalBest, 'log')}`, 'gold'),
          me.dailyRank !== null ? chip('medal', `${me.dailyRank}/${me.participants}`, `Rank ${me.dailyRank} of ${me.participants}`, 'plain') : null,
          me.improved ? h('b', { class: 'live-best' }, icon('star'), h('span', { text: 'New best!' })) : null
        );
        for (const c of standing.querySelectorAll('.chip')) c.setAttribute('aria-hidden', 'true');
        standing.hidden = false;
      }
    },
    fail: (message) => {
      el.dataset.state = 'unconfirmed';
      status.dataset.tone = 'retry';
      status.querySelector('.spinner')?.remove();
      status.prepend(icon('alert'));
      setText(stampWord, 'Not confirmed');
      // The reason is worth reading here: it says whose count is shown.
      statusText.className = 'result-status-detail';
      setText(statusText, message);
    },
  };
};
