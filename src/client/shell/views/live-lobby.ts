import { LIVE_RULES, type LivePlayer } from '../../../shared/contracts/live.ts';
import { slotStyle } from '../../live/colours.ts';
import type { NetStatus } from '../../live/net.ts';
import { tip } from '../chips.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText } from '../dom.ts';
import { pageClass, type View } from './view.ts';

/**
 * The live lobby (D-037): the next round's start on a timer ring, eight
 * seats filling with the beavers who joined (a beaver on a stump ringed in
 * its slot's colour, and its name: D-044), three picture tips and a way
 * out. It is plainly the ranked daily (the badge, and a sentence for
 * screen readers): your best match today is your leaderboard entry. A
 * logged-out guest's lobby says Guest instead (D-046): the same race, unranked.
 */

export type LobbyModel = {
  phase: 'joining' | 'waiting' | 'starting';
  startAtMs: number | null;
  joinClosesAtMs: number | null;
  players: readonly LivePlayer[];
  status: NetStatus | null;
  /** A logged-out guest's race (D-046): labelled Guest, never ranked. */
  guest: boolean;
};

export type LobbyActions = { leave(): void };

const clockText = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

/** The connection in a word (the icon and the word carry it; the sentence is for screen readers). */
const STATUS: Record<NetStatus, { word: string; said: string }> = {
  connecting: { word: 'Connecting', said: 'Connecting…' },
  live: { word: 'Live', said: 'Connected live' },
  polling: { word: 'Live', said: 'Connected (updates every half second)' },
  reconnecting: { word: 'Reconnecting', said: 'Reconnecting…' },
};

const SVG = 'http://www.w3.org/2000/svg';
/** A ring that empties as the start nears (its length is set in CSS from `--left`). */
const timerRing = (): SVGSVGElement => {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  svg.setAttribute('class', 'lobby-ring');
  svg.setAttribute('aria-hidden', 'true');
  for (const cls of ['lobby-ring-track', 'lobby-ring-fill']) {
    const circle = document.createElementNS(SVG, 'circle');
    circle.setAttribute('cx', '60');
    circle.setAttribute('cy', '60');
    circle.setAttribute('r', '52');
    circle.setAttribute('pathLength', '100');
    circle.setAttribute('class', cls);
    svg.append(circle);
  }
  return svg;
};

export const liveLobbyView = (clock: { now(): number }, actions: LobbyActions, initial: LobbyModel, title: string): View & { update(model: LobbyModel): void } => {
  let model = initial;
  const countdown = h('b', { class: 'lobby-countdown', attrs: { 'aria-live': 'off' } });
  const ring = h('div', { class: 'lobby-timer' }, timerRing(), countdown);
  const heading = h('h1', { id: 'lobby-title', class: 'lobby-title' }, h('span', { class: 'lobby-lead', text: 'Next race' }), h('span', { class: 'sr-only', text: ' in ' }));
  const roster = h('ul', { class: 'lobby-roster', label: 'Beavers in this race' });
  const count = h('p', { class: 'lobby-count sr-only', role: 'status' });
  const seatsTag = h('b', { class: 'lobby-seats-count', attrs: { 'aria-hidden': 'true' } });
  const statusWord = h('span', {});
  const status = h('p', { class: 'lobby-status' }, icon('signal'), statusWord);
  const leave = h('button', { class: 'btn lobby-leave', onClick: () => actions.leave() }, icon('door'), h('span', { text: 'Leave' }));
  // What the race counts for: the badge, and the sentence a screen reader hears.
  const badgeSlot = h('span', { class: 'lobby-badge' });
  const about = h('p', { class: 'sr-only' });
  let shownGuest: boolean | null = null;
  const showKind = (guest: boolean): void => {
    if (guest === shownGuest) return;
    shownGuest = guest;
    badgeSlot.replaceChildren(modeBadge(guest ? 'guest' : 'ranked'));
    setText(
      about,
      guest
        ? 'You’re racing as a guest: up to 8 beavers race on today’s river, a new round every minute. Guest races aren’t ranked; sign in to rank.'
        : 'This is the ranked daily: up to 8 beavers race on today’s river, a new round every minute. Your best match today is your leaderboard score.'
    );
  };

  const el = h(
    'section',
    { class: pageClass('lobby'), attrs: { 'aria-labelledby': 'lobby-title' } },
    h(
      'div',
      { class: 'panel lobby-card' },
      h('p', { class: 'lobby-kind' }, badgeSlot, h('span', { class: 'lobby-live' }, h('i', { class: 'live-dot', attrs: { 'aria-hidden': 'true' } }), h('span', { text: 'Live' })), h('span', { class: 'lobby-map', text: title })),
      about,
      heading,
      ring,
      h('div', { class: 'lobby-seats' }, h('p', { class: 'lobby-seats-head' }, icon('users'), seatsTag), roster, count),
      h(
        'ul',
        { class: 'lobby-tips', label: 'Tips' },
        tip('log', 'Shared logs', 'Grab logs and bank them at the lodge. Everyone shares the same logs.'),
        tip('bridge', 'Shared bridges', 'Bridges are shared: anyone can cross a bridge anyone built.'),
        tip('bump', 'Bumps spill logs', 'Bump a beaver carrying logs and up to 3 fly loose for anyone to grab. No bumps near the lodge.')
      ),
      h('div', { class: 'lobby-actions' }, leave, status)
    )
  );

  const render = (): void => {
    const now = clock.now();
    let left = 1;
    if (model.phase === 'joining' || model.startAtMs === null) {
      setText(countdown, '…');
      countdown.dataset.phase = 'joining';
    } else if (model.phase === 'starting' || (model.joinClosesAtMs !== null && now >= model.joinClosesAtMs)) {
      setText(countdown, model.status === 'reconnecting' ? 'Retrying…' : 'Starting…');
      countdown.dataset.phase = 'starting';
      left = 0;
    } else {
      setText(countdown, clockText(model.startAtMs - now));
      countdown.dataset.phase = 'waiting';
      left = Math.max(0, Math.min(1, (model.startAtMs - now) / LIVE_RULES.roundCadenceMs));
    }
    ring.style.setProperty('--left', left.toFixed(3));
    ring.dataset.phase = countdown.dataset.phase;
    const closed = model.phase === 'starting' || (model.joinClosesAtMs !== null && now >= model.joinClosesAtMs);
    leave.toggleAttribute('disabled', model.phase === 'joining');
    leave.title = closed ? 'Return to launch; this race continues without you' : 'Leave this room';
  };

  // Beavers already seated are redrawn as they are; a newcomer pops onto its stump.
  let seated: Set<number> | null = null;
  let rosterKey = '';
  const update = (next: LobbyModel): void => {
    model = next;
    showKind(model.guest);
    const key = model.players.map((p) => `${p.slot}:${p.displayName}:${p.isMe}`).join('|');
    const before = seated;
    if (key !== rosterKey || seated === null) {
      rosterKey = key;
      seated = new Set(model.players.map((p) => p.slot));
      const seats: HTMLElement[] = model.players.map((p) =>
        h(
          'li',
          { class: 'lobby-beaver', data: { me: String(p.isMe), new: String(before !== null && !before.has(p.slot)) } },
          h('span', { class: 'lobby-stump', attrs: { style: slotStyle(p.slot) } }, icon('beaver')),
          h('span', { class: 'lobby-name', text: p.displayName }),
          p.isMe ? h('span', { class: 'lobby-you', text: 'you' }) : null
        )
      );
      // Empty seats show how many more beavers can still join (decorative).
      for (let i = model.players.length; i < LIVE_RULES.maxPlayers; i += 1) {
        seats.push(h('li', { class: 'lobby-empty', attrs: { 'aria-hidden': 'true' } }, h('span', { class: 'lobby-stump' })));
      }
      roster.replaceChildren(...seats);
    }
    const n = model.players.length;
    setText(seatsTag, `${n}/${LIVE_RULES.maxPlayers}`);
    setText(count, model.phase === 'joining' ? 'Joining the next race…' : `${n} of ${LIVE_RULES.maxPlayers} ${n === 1 ? 'beaver' : 'beavers'} ready${n < 2 ? ' — others can still join' : ''}`);
    const word = model.status ? STATUS[model.status] : null;
    setText(statusWord, word?.word ?? '');
    status.title = word?.said ?? '';
    status.setAttribute('aria-label', word?.said ?? '');
    status.hidden = word === null;
    status.dataset.status = model.status ?? 'none';
    render();
  };

  update(initial);
  const timer = window.setInterval(render, 250);
  return { el, focus: heading, update, destroy: () => window.clearInterval(timer) };
};
