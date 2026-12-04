import type { LiveResultResponse } from '../../../shared/contracts/live.ts';
import { slotColour } from '../../live/colours.ts';
import type { LiveLocalResult } from '../../live/runtime.ts';
import { fill, h, icon, setText } from '../dom.ts';
import { pageClass, type View } from './view.ts';

/**
 * Live match results (D-037). The device's own prediction shows at once,
 * labelled as unconfirmed; the server's replay of everyone's stored inputs
 * replaces it as soon as it arrives and is the only truth (places, scores,
 * the daily best and rank).
 */

export type LiveResultsState = 'checking' | 'confirmed' | 'unconfirmed';
export type LiveResultsActions = { raceAgain(): void; leaderboard(): void; toLaunch(): void };

type Row = { slot: number; place: number; name: string; score: number; bumps: number; logsLost: number; me: boolean };

const ordinal = (n: number): string => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export const liveResultsView = (
  local: LiveLocalResult,
  mySlot: number,
  title: string,
  actions: LiveResultsActions
): View & { confirm(result: LiveResultResponse): void; fail(message: string): void } => {
  const place = h('h1', { id: 'live-results-title' });
  const statusText = h('span', { class: 'result-status-text' });
  const status = h('p', { class: 'result-status', role: 'status' }, h('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), statusText);
  const body = h('tbody');
  const standing = h('p', { class: 'result-standing live-standing', hidden: true });
  const again = h('button', { class: 'btn btn-primary live-again', onClick: () => actions.raceAgain() }, icon('play'), h('span', { text: 'Join next round' }));

  const el = h(
    'section',
    { class: pageClass('live-results'), attrs: { 'aria-labelledby': 'live-results-title' } },
    h(
      'div',
      { class: 'panel live-results-card' },
      h('div', { class: 'results-head' }, h('p', { class: 'results-day', text: `Live race · ${title}` }), place),
      status,
      h(
        'table',
        { class: 'live-table' },
        h('caption', { class: 'sr-only', text: 'Match standings' }),
        h(
          'thead',
          {},
          h('tr', {}, h('th', { text: '#', attrs: { scope: 'col' } }), h('th', { text: 'Beaver', attrs: { scope: 'col' } }), h('th', { text: 'Banked', attrs: { scope: 'col' } }), h('th', { text: 'Bumps', attrs: { scope: 'col' } }), h('th', { text: 'Lost', attrs: { scope: 'col' } }))
        ),
        body
      ),
      standing,
      h(
        'div',
        { class: 'results-actions' },
        again,
        h('button', { class: 'btn', onClick: () => actions.leaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' })),
        h('button', { class: 'btn btn-quiet', onClick: () => actions.toLaunch() }, icon('back'), h('span', { text: 'Back to the lodge' }))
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
            h('td', { class: 'live-place', text: String(row.place) }),
            h(
              'td',
              { class: 'live-name' },
              h('span', { class: 'slot-dot', attrs: { style: `--slot:${slotColour(row.slot).css}`, 'aria-hidden': 'true' } }),
              h('span', { text: row.name }),
              row.me ? h('span', { class: 'lobby-you', text: 'you' }) : null
            ),
            h('td', { class: 'live-score', text: String(row.score) }),
            h('td', { text: String(row.bumps) }),
            h('td', { text: String(row.logsLost) })
          )
        )
    );
    const mine = rows.find((row) => row.me);
    setText(place, mine ? `You placed ${ordinal(mine.place)} of ${rows.length}` : 'Race over');
  };

  showRows(local.standings.map((s) => ({ slot: s.slot, place: s.place, name: s.name, score: s.score, bumps: s.bumps, logsLost: s.logsLost, me: s.me })));
  el.dataset.state = 'checking';
  status.dataset.tone = 'pending';
  setText(statusText, 'Your device’s count. Checking with the server…');

  return {
    el,
    focus: place,
    confirm: (result) => {
      if (el.dataset.state === 'confirmed') return;
      el.dataset.state = 'confirmed';
      status.dataset.tone = 'verified';
      status.querySelector('.spinner')?.remove();
      status.prepend(icon('check'));
      setText(statusText, 'Verified by the server from everyone’s inputs.');
      showRows(result.standings.map((s) => ({ slot: s.slot, place: s.place, name: s.displayName, score: s.score, bumps: s.bumps, logsLost: s.logsLost, me: s.slot === mySlot })));
      const me = result.me;
      if (me) {
        const bits = [`Your best today: ${plural(me.personalBest, 'log')}`];
        if (me.dailyRank !== null) bits.push(`rank ${me.dailyRank} of ${me.participants}`);
        fill(standing, icon('trophy'), h('span', { text: bits.join(' · ') }), me.improved ? h('b', { class: 'live-best', text: 'New best!' }) : null);
        standing.hidden = false;
      }
    },
    fail: (message) => {
      el.dataset.state = 'unconfirmed';
      status.dataset.tone = 'retry';
      status.querySelector('.spinner')?.remove();
      setText(statusText, message);
    },
  };
};
