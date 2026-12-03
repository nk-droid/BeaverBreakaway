import type { BootstrapResponse } from '../../../shared/contracts/api.ts';
import { parseIso } from '../../../shared/contracts/time.ts';
import type { ServerClock } from '../clock.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText } from '../dom.ts';
import { formatDay, formatDuration, plural, rankedAvailability, statusLine, type PlayMode } from '../format.ts';
import { describeMap, drawMapPreview } from '../map-preview.ts';
import { moderatorEntry } from '../../moderator/entry.ts';
import { pageClass, type View } from './view.ts';

export type LaunchActions = {
  play(mode: PlayMode): void;
  help(): void;
  leaderboard(): void;
  signIn(): void;
};

/** The expanded launch screen: today's map, status, standing and the way in. */
export const launchView = (boot: BootstrapResponse, clock: ServerClock, actions: LaunchActions, notice?: HTMLElement): View => {
  const challenge = boot.challenge;
  const manifest = challenge?.manifest ?? null;
  const ranked = rankedAvailability(boot).ranked;
  const line = statusLine(boot, clock.now());
  const mode: PlayMode = ranked ? 'ranked' : 'practice';

  const canvas = h('canvas', { class: 'map-preview', role: 'img', label: manifest ? describeMap(manifest) : 'No map' });
  const mapWrap = h('div', { class: 'launch-map' }, canvas);

  const player = boot.player;
  const standingBits: string[] = [];
  if (player.best !== null) standingBits.push(`Your best: ${plural(player.best, 'log')}`);
  if (player.rank !== null && challenge) standingBits.push(`Rank ${player.rank} of ${challenge.competition.participants}`);
  if (player.streak && player.streak.current > 0) standingBits.push(`Streak: ${plural(player.streak.current, 'day')}`);

  const play = h(
    'button',
    { class: 'btn btn-primary launch-play', onClick: () => actions.play(mode) },
    icon('play'),
    h('span', { text: ranked ? (player.best !== null ? 'Beat your best' : 'Play ranked') : 'Practice' })
  );
  const nextTime = h('time', { text: '—' });

  const el = h(
    'section',
    { class: pageClass('launch'), attrs: { 'aria-labelledby': 'launch-title' } },
    mapWrap,
    h(
      'div',
      { class: 'launch-info' },
      h(
        'p',
        { class: 'day' },
        icon('calendar'),
        h('span', { text: challenge ? `Daily #${challenge.competition.dailyNumber} · ${formatDay(challenge.manifest.dayKey)}` : 'Daily challenge' })
      ),
      h('h1', { id: 'launch-title', text: manifest?.title ?? 'No river today' }),
      notice ?? null,
      h('p', { class: 'twist', text: manifest?.description ?? '' }),
      h('div', { class: 'status', data: { tone: line.tone } }, modeBadge(line.mode), h('span', { class: 'status-text', role: 'status', text: line.detail })),
      standingBits.length > 0 ? h('p', { class: 'standing' }, icon('trophy'), h('span', { text: standingBits.join(' · ') })) : null,
      !player.signedIn && challenge?.competition.state === 'OPEN'
        ? h('button', { class: 'btn btn-quiet sign-in', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: 'Sign in to play ranked' }))
        : null,
      h('div', { class: 'launch-actions' }, play),
      h(
        'p',
        { class: 'launch-note' },
        icon(ranked ? 'lock' : 'leaf'),
        h('span', { text: ranked ? '60 seconds, no pausing. Only your best run counts.' : 'Practice runs are never ranked.' })
      ),
      h(
        'div',
        { class: 'launch-more' },
        ranked ? h('button', { class: 'btn', onClick: () => actions.play('practice') }, icon('leaf'), h('span', { text: 'Practice' })) : null,
        h('button', { class: 'btn', onClick: () => actions.help() }, icon('help'), h('span', { text: 'How to play' })),
        h('button', { class: 'btn', onClick: () => actions.leaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' })),
        // A70: moderators only; the tools load on demand and the server re-checks authority.
        moderatorEntry(boot)
      ),
      h('p', { class: 'next' }, icon('clock'), h('span', { text: 'New river in ' }), nextTime)
    )
  );

  let drawn = 0;
  let frame = 0;
  const redraw = (): void => {
    frame = 0;
    if (!manifest) return;
    const rect = mapWrap.getBoundingClientRect();
    const size = Math.floor(Math.min(rect.width, rect.height, 560));
    if (size < 48 || size === drawn) return;
    drawn = size;
    drawMapPreview(canvas, manifest, size, { showStart: true });
  };
  const observer = new ResizeObserver(() => {
    if (frame === 0) frame = requestAnimationFrame(redraw);
  });
  observer.observe(mapWrap);

  const nextDay = parseIso(boot.nextDayAt);
  const tick = (): void => setText(nextTime, nextDay === null ? '—' : formatDuration(nextDay - clock.now()));
  tick();
  const timer = window.setInterval(tick, 1000);

  return {
    el,
    focus: play,
    destroy: () => {
      observer.disconnect();
      window.clearInterval(timer);
      if (frame !== 0) cancelAnimationFrame(frame);
    },
  };
};
