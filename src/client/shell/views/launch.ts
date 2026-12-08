import type { BootstrapResponse } from '../../../shared/contracts/api.ts';
import { parseIso } from '../../../shared/contracts/time.ts';
import { chip } from '../chips.ts';
import type { ServerClock } from '../clock.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText } from '../dom.ts';
import { TRAINING_RIVER } from '../../game/trainingRiver.ts';
import { formatDay, formatDuration, guestRace, noDailyCopy, rankedAvailability, statusChips, statusLine, type PlayMode } from '../format.ts';
import { describeMap, drawMapPreview, practiceMap, practiceTag } from '../map-preview.ts';
import { moderatorEntry } from '../../moderator/entry.ts';
import { pageClass, type View } from './view.ts';

export type LaunchActions = {
  play(mode: PlayMode): void;
  help(): void;
  leaderboard(): void;
  signIn(): void;
  /** No playable daily: practice the bundled training river. */
  practiceTraining(): void;
  /** No playable daily: practice bootstrap.practiceAlternative; false when it can't be opened. */
  practiceAlternative(): Promise<boolean>;
  /** Today's ranked play joins a live race (D-037). */
  live?: boolean;
};

/** The time to the next river: an hourglass and the time (the words are for screen readers and the tooltip). */
const nextRiver = (time: HTMLElement): HTMLElement =>
  h('p', { class: 'next', attrs: { title: 'New river in' } }, icon('hourglass'), h('span', { class: 'sr-only', text: 'New river in ' }), time);

/** A secondary action as a tile: the icon over one word. */
const tile = (name: 'leaf' | 'help' | 'podium', text: string, onClick: () => void): HTMLButtonElement =>
  h('button', { class: 'btn launch-tile', onClick }, icon(name), h('span', { text }));

/** Redraws a square preview whenever its box changes size. */
const livePreview = (wrap: HTMLElement, canvas: HTMLCanvasElement, draw: (size: number) => void): (() => void) => {
  let drawn = 0;
  let frame = 0;
  const redraw = (): void => {
    frame = 0;
    const rect = wrap.getBoundingClientRect();
    const size = Math.floor(Math.min(rect.width, rect.height, 560));
    if (size < 48 || size === drawn) return;
    drawn = size;
    draw(size);
  };
  const observer = new ResizeObserver(() => {
    if (frame === 0) frame = requestAnimationFrame(redraw);
  });
  observer.observe(wrap);
  void canvas;
  return () => {
    observer.disconnect();
    if (frame !== 0) cancelAnimationFrame(frame);
  };
};

/**
 * A post with no playable daily (the probe post, another app post, or a day
 * that can't load): the training river preview, honest copy, and practice
 * as the way in. Nothing here says ranked.
 */
const noDailyView = (boot: BootstrapResponse, clock: ServerClock, actions: LaunchActions, notice?: HTMLElement): View => {
  const copy = noDailyCopy(boot);
  const canvas = h('canvas', { class: 'map-preview', role: 'img', label: 'The training river map' });
  const tagText = h('span', { text: practiceTag(null) });
  const mapWrap = h('div', { class: 'launch-map' }, h('span', { class: 'preview-holder' }, canvas, h('span', { class: 'preview-tag' }, icon('leaf'), tagText)));
  const alternative = boot.practiceAlternative;
  // Visible labels stay short; the hidden words say which river each one plays.
  const training = alternative
    ? h('button', { class: 'btn launch-play', onClick: () => actions.practiceTraining() }, icon('leaf'), h('span', { class: 'sr-only', text: 'Practice on the ' }), h('span', { text: 'Training river' }))
    : h('button', { class: 'btn btn-primary launch-play', onClick: () => actions.practiceTraining() }, icon('leaf'), h('span', { text: 'Practice' }), h('span', { class: 'sr-only', text: ' on the training river' }));
  let primary: HTMLButtonElement = training;
  const buttons: HTMLElement[] = [];
  if (alternative) {
    const label = h('span', { text: alternative.title });
    const past = h('button', { class: 'btn btn-primary launch-play' }, icon('leaf'), h('span', { class: 'sr-only', text: 'Practice ' }), label);
    past.addEventListener('click', () => {
      label.textContent = 'Opening…';
      void actions.practiceAlternative().then((ok) => {
        if (!ok) label.textContent = 'Couldn’t open it';
      });
    });
    buttons.push(past);
    primary = past;
  }
  buttons.push(training);
  const nextTime = h('time', { text: '—' });
  const el = h(
    'section',
    { class: `${pageClass('launch')} is-no-daily`, attrs: { 'aria-labelledby': 'launch-title' } },
    mapWrap,
    h(
      'div',
      { class: 'launch-info' },
      h('h1', { id: 'launch-title', text: copy.title }),
      notice ?? null,
      h('p', { class: 'twist', text: copy.detail }),
      h(
        'div',
        { class: 'status', data: { tone: 'unavailable' } },
        modeBadge('practice'),
        h('span', { class: 'status-text sr-only', role: 'status', text: 'Practice runs stay on this device and are never ranked.' })
      ),
      h('div', { class: 'launch-actions launch-actions-stack' }, ...buttons),
      h('div', { class: 'launch-more' }, tile('help', 'Rules', () => actions.help()), moderatorEntry(boot)),
      nextRiver(nextTime)
    )
  );
  // The preview shows what the primary button plays: the past day when one is
  // offered (the training river stands in until its map arrives).
  let shown = TRAINING_RIVER;
  let alive = true;
  const stop = livePreview(mapWrap, canvas, (size) => drawMapPreview(canvas, shown, size, { showStart: true }));
  if (alternative) {
    void practiceMap(alternative.dayKey).then((manifest) => {
      if (!manifest || !alive) return;
      shown = manifest;
      setText(tagText, practiceTag(manifest.dayKey));
      canvas.setAttribute('aria-label', describeMap(manifest));
      const size = parseFloat(canvas.style.width);
      if (size > 0) drawMapPreview(canvas, manifest, size, { showStart: true });
    });
  }
  const nextDay = parseIso(boot.nextDayAt);
  const tick = (): void => setText(nextTime, nextDay === null ? '—' : formatDuration(nextDay - clock.now()));
  tick();
  const timer = window.setInterval(tick, 1000);
  return {
    el,
    focus: primary,
    destroy: () => {
      alive = false;
      stop();
      window.clearInterval(timer);
    },
  };
};

/**
 * The expanded launch screen: today's map, status, standing and the way in.
 * A logged-out visitor on an open daily races live as a guest (D-046): the
 * same "Race live" button, a Guest badge, and "Sign in to rank" beside it.
 */
export const launchView = (boot: BootstrapResponse, clock: ServerClock, actions: LaunchActions, notice?: HTMLElement): View => {
  if (!boot.challenge) return noDailyView(boot, clock, actions, notice);
  const challenge = boot.challenge;
  const manifest = challenge?.manifest ?? null;
  const ranked = rankedAvailability(boot).ranked;
  const guest = !ranked && actions.live === true && guestRace(boot);
  const line = statusLine(boot, clock.now());
  const mode: PlayMode = ranked || guest ? 'ranked' : 'practice';

  const canvas = h('canvas', { class: 'map-preview', role: 'img', label: manifest ? describeMap(manifest) : 'No map' });
  const mapWrap = h('div', { class: 'launch-map' }, canvas);

  const player = boot.player;
  const live = (ranked || guest) && actions.live === true;
  const play = h(
    'button',
    { class: `btn btn-primary launch-play${live ? ' is-live' : ''}`, onClick: () => actions.play(mode) },
    icon('play'),
    h('span', { text: live ? 'Race live' : ranked ? (player.best !== null ? 'Beat your best' : 'Play ranked') : 'Practice' }),
    live ? h('span', { class: 'live-dot', attrs: { 'aria-hidden': 'true' } }) : null,
    // The mode's rules, for screen readers (the Rules screen has them for everyone).
    h('span', {
      class: 'sr-only',
      text: guest
        ? ': up to 8 beavers, a new round every minute. As a guest you race with everyone, but your score is not ranked.'
        : ranked
          ? live
            ? ': up to 8 beavers, a new round every minute. Your best match counts.'
            : ': 60 seconds, no pausing. Only your best run counts.'
          : ': never ranked.',
    })
  );
  const nextTime = h('time', { text: '—' });
  const chips = statusChips(boot, clock.now(), { streak: true });
  const dayNumber = challenge.competition.dailyNumber;

  const el = h(
    'section',
    { class: pageClass('launch'), attrs: { 'aria-labelledby': 'launch-title' } },
    mapWrap,
    h(
      'div',
      { class: 'launch-info' },
      h(
        'div',
        { class: 'launch-head' },
        h('h1', { id: 'launch-title', text: manifest?.title ?? 'No river today' }),
        h('p', { class: 'day' }, icon('calendar'), h('span', { class: 'sr-only', text: 'Daily ' }), h('span', { class: 'day-num', text: `#${dayNumber}` }), ' ', h('span', { text: formatDay(challenge.manifest.dayKey) }))
      ),
      notice ?? null,
      h('p', { class: 'twist', text: manifest?.description ?? '', attrs: { title: manifest?.description ?? '' } }),
      h(
        'div',
        { class: 'status', data: { tone: line.tone } },
        modeBadge(guest ? 'guest' : line.mode),
        h('span', { class: 'status-chips', attrs: { 'aria-hidden': 'true' } }, ...chips.map((c) => chip(c.icon, c.value, c.said, c.tone))),
        h('span', {
          class: 'status-text sr-only',
          role: 'status',
          text: [
            guest ? 'Racing as a guest: your races are not ranked until you sign in.' : '',
            line.detail,
            ...chips.filter((c) => c.icon === 'flame').map((c) => `${c.said}.`),
          ]
            .filter(Boolean)
            .join(' '),
        })
      ),
      !player.signedIn && challenge?.competition.state === 'OPEN' && boot.features.ranked
        ? h('button', { class: 'btn btn-quiet sign-in', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: 'Sign in to rank' }))
        : null,
      h('div', { class: 'launch-actions' }, play),
      h(
        'div',
        { class: 'launch-more' },
        ranked || guest ? tile('leaf', 'Practice', () => actions.play('practice')) : null,
        tile('help', 'Rules', () => actions.help()),
        tile('podium', 'Ranks', () => actions.leaderboard()),
        // A70: moderators only; the tools load on demand and the server re-checks authority.
        moderatorEntry(boot)
      ),
      nextRiver(nextTime)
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
