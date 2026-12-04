import type { BootstrapResponse } from '../../../shared/contracts/api.ts';
import { parseIso } from '../../../shared/contracts/time.ts';
import type { ServerClock } from '../clock.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText } from '../dom.ts';
import { TRAINING_RIVER } from '../../game/trainingRiver.ts';
import { formatDay, formatDuration, noDailyCopy, plural, rankedAvailability, statusLine, type PlayMode } from '../format.ts';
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
  const training = h('button', { class: `btn ${alternative ? '' : 'btn-primary'} launch-play`.trim(), onClick: () => actions.practiceTraining() }, icon('leaf'), h('span', { text: 'Practice on the training river' }));
  let primary: HTMLButtonElement = training;
  const buttons: HTMLElement[] = [];
  if (alternative) {
    const label = h('span', { text: `Practice “${alternative.title}”` });
    const past = h('button', { class: 'btn btn-primary launch-play' }, icon('leaf'), label);
    past.addEventListener('click', () => {
      label.textContent = 'Opening…';
      void actions.practiceAlternative().then((ok) => {
        if (!ok) label.textContent = 'That day couldn’t be opened';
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
      h('p', { class: 'day' }, icon('leaf'), h('span', { text: 'Practice while you wait' })),
      h('h1', { id: 'launch-title', text: copy.title }),
      notice ?? null,
      h('p', { class: 'twist', text: copy.detail }),
      h('div', { class: 'status', data: { tone: 'unavailable' } }, modeBadge('practice'), h('span', { class: 'status-text', role: 'status', text: 'Practice runs stay on this device and are never ranked.' })),
      h('div', { class: 'launch-actions launch-actions-stack' }, ...buttons),
      h(
        'div',
        { class: 'launch-more' },
        h('button', { class: 'btn', onClick: () => actions.help() }, icon('help'), h('span', { text: 'How to play' })),
        moderatorEntry(boot)
      ),
      h('p', { class: 'next' }, icon('clock'), h('span', { text: 'New river in ' }), nextTime)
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

/** The expanded launch screen: today's map, status, standing and the way in. */
export const launchView = (boot: BootstrapResponse, clock: ServerClock, actions: LaunchActions, notice?: HTMLElement): View => {
  if (!boot.challenge) return noDailyView(boot, clock, actions, notice);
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
    h('span', { text: ranked ? (actions.live ? 'Join the live race' : player.best !== null ? 'Beat your best' : 'Play ranked') : 'Practice' })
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
      !player.signedIn && challenge?.competition.state === 'OPEN' && boot.features.ranked
        ? h('button', { class: 'btn btn-quiet sign-in', onClick: () => actions.signIn() }, icon('signIn'), h('span', { text: actions.live ? 'Sign in to race live (ranked)' : 'Sign in to play ranked' }))
        : null,
      h('div', { class: 'launch-actions' }, play),
      h(
        'p',
        { class: 'launch-note' },
        icon(ranked ? 'lock' : 'leaf'),
        h('span', {
          text: ranked
            ? actions.live
              ? 'Live race: up to 8 beavers, a new round every minute. Your best match counts.'
              : '60 seconds, no pausing. Only your best run counts.'
            : 'Practice runs are never ranked.',
        })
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
