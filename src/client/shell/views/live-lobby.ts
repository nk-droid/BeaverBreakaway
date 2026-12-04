import type { LivePlayer } from '../../../shared/contracts/live.ts';
import { slotColour } from '../../live/colours.ts';
import type { NetStatus } from '../../live/net.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText } from '../dom.ts';
import { pageClass, type View } from './view.ts';

/**
 * The live lobby (D-037): the next round's start, who has joined, a way out
 * and a few tips. It is plainly the ranked daily: your best match today is
 * your leaderboard entry.
 */

export type LobbyModel = {
  phase: 'joining' | 'waiting' | 'starting';
  startAtMs: number | null;
  joinClosesAtMs: number | null;
  players: readonly LivePlayer[];
  status: NetStatus | null;
};

export type LobbyActions = { leave(): void };

const clockText = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

const STATUS_TEXT: Record<NetStatus, string> = {
  connecting: 'Connecting…',
  live: 'Connected live',
  polling: 'Connected (updates every half second)',
  reconnecting: 'Reconnecting…',
};

export const liveLobbyView = (clock: { now(): number }, actions: LobbyActions, initial: LobbyModel, title: string): View & { update(model: LobbyModel): void } => {
  let model = initial;
  const countdown = h('b', { class: 'lobby-countdown', attrs: { 'aria-live': 'off' } });
  const heading = h('h1', { id: 'lobby-title', class: 'lobby-title' }, h('span', { class: 'lobby-lead', text: 'Next race in' }), countdown);
  const roster = h('ul', { class: 'lobby-roster', label: 'Beavers in this race' });
  const count = h('p', { class: 'lobby-count', role: 'status' });
  const status = h('p', { class: 'lobby-status' });
  const leave = h('button', { class: 'btn lobby-leave', onClick: () => actions.leave() }, icon('back'), h('span', { text: 'Leave' }));

  const tip = (name: 'lodge' | 'bridge' | 'log' | 'trophy', text: string): HTMLElement => h('li', {}, icon(name), h('span', { text }));
  const el = h(
    'section',
    { class: `${pageClass('lobby')}`, attrs: { 'aria-labelledby': 'lobby-title' } },
    h(
      'div',
      { class: 'panel lobby-card' },
      h('p', { class: 'lobby-kind' }, modeBadge('ranked'), h('span', { text: `Live race · ${title}` })),
      heading,
      h('p', { class: 'lobby-note', text: 'This is the ranked daily: up to 8 beavers race on today’s river, a new round every minute. Your best match today is your leaderboard score.' }),
      count,
      roster,
      h(
        'ul',
        { class: 'lobby-tips', label: 'Tips' },
        tip('log', 'Grab logs and bank them at the lodge. Everyone shares the same logs.'),
        tip('bridge', 'Bridges are shared: anyone can cross a bridge anyone built.'),
        tip('trophy', 'Bump a beaver carrying logs and up to 3 fly loose for anyone to grab. No bumps near the lodge.')
      ),
      h('div', { class: 'lobby-actions' }, leave),
      status
    )
  );

  const render = (): void => {
    const now = clock.now();
    if (model.phase === 'joining' || model.startAtMs === null) {
      setText(countdown, '…');
      countdown.dataset.phase = 'joining';
    } else if (model.phase === 'starting' || (model.joinClosesAtMs !== null && now >= model.joinClosesAtMs)) {
      setText(countdown, 'now!');
      countdown.dataset.phase = 'starting';
    } else {
      setText(countdown, clockText(model.startAtMs - now));
      countdown.dataset.phase = 'waiting';
    }
    const closed = model.phase === 'starting' || (model.joinClosesAtMs !== null && now >= model.joinClosesAtMs);
    leave.toggleAttribute('disabled', closed || model.phase === 'joining');
  };

  const update = (next: LobbyModel): void => {
    model = next;
    roster.replaceChildren(
      ...model.players.map((p) => {
        const colour = slotColour(p.slot);
        return h(
          'li',
          { class: 'lobby-beaver', data: { me: String(p.isMe) } },
          h('span', { class: 'slot-dot', attrs: { style: `--slot:${colour.css}`, 'aria-hidden': 'true' } }),
          h('span', { class: 'lobby-name', text: p.displayName }),
          p.isMe ? h('span', { class: 'lobby-you', text: 'you' }) : null
        );
      })
    );
    const n = model.players.length;
    setText(count, model.phase === 'joining' ? 'Joining the next race…' : `${n} of 8 ${n === 1 ? 'beaver' : 'beavers'} ready${n < 2 ? ' — others can still join' : ''}`);
    setText(status, model.status ? STATUS_TEXT[model.status] : '');
    status.dataset.status = model.status ?? 'none';
    render();
  };

  update(initial);
  const timer = window.setInterval(render, 250);
  return { el, focus: heading, update, destroy: () => window.clearInterval(timer) };
};
