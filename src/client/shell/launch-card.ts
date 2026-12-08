import type { BootstrapResponse } from '../../shared/contracts/api.ts';
import { DAY_MS, dayKeyOf, dayStartMs, parseIso } from '../../shared/contracts/time.ts';
import { createApiClient, type ApiClient } from './api.ts';
import { ServerClock } from './clock.ts';
import { chip } from './chips.ts';
import { h, icon, setText } from './dom.ts';
import { TRAINING_RIVER } from '../game/trainingRiver.ts';
import { formatDay, formatDuration, guestRace, noDailyCopy, playLabel, statusChips, statusLine } from './format.ts';
import { describeMap, drawMapPreview, practiceMap, practiceTag } from './map-preview.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { openExpanded, postReference, promptSignIn } from './platform.ts';
import { writeRoute } from './storage.ts';

/**
 * The inline feed card (GAMEPLAY "Screen requirements: Inline launch"):
 * title, day, map preview, one-line twist, play button, competition status
 * and time to the next day. It never loads Phaser; the button opens the
 * expanded game view from the click itself.
 */

export type LaunchCardOptions = {
  api?: ApiClient;
  clock?: ServerClock;
};

export const mountLaunchCard = (root: HTMLElement, options: LaunchCardOptions = {}): { destroy(): void } => {
  const api = options.api ?? createApiClient();
  const clock = options.clock ?? new ServerClock();
  const reference = postReference();

  const dayPrefix = h('span', { class: 'sr-only', text: 'Daily ' });
  const dayText = h('span', { text: reference ? formatDay(reference.dayKey) : 'Daily challenge' });
  const title = h('h1', { id: 'bb-title', class: 'card-title', text: 'Today’s river' });
  const canvas = h('canvas', { class: 'map-preview', role: 'img', label: 'Map preview loading', hidden: true });
  // A diorama-shaped placeholder holds the map's place until the first draw.
  const skeleton = h('span', { class: 'preview-skeleton' });
  const previewWrap = h('div', { class: 'preview-wrap' }, skeleton, canvas);
  const twist = h('p', { class: 'twist', text: 'Haul logs home before the minute runs out.' });
  const badge = h('span', { class: 'mode-badge', data: { mode: 'practice' } }, icon('leaf'), h('span', { text: 'Practice' }));
  // The chips are what the eye reads; the sentence beside them is what a screen reader hears.
  const chips = h('span', { class: 'status-chips', attrs: { 'aria-hidden': 'true' } });
  const statusText = h('span', { class: 'status-text sr-only', role: 'status', text: 'Checking today’s river…' });
  const signIn = h(
    'button',
    { class: 'btn btn-quiet sign-in', hidden: true, onClick: () => promptSignIn() },
    icon('signIn'),
    h('span', { text: 'Sign in to rank' })
  );
  const status = h('div', { class: 'status' }, badge, chips, statusText, signIn);
  const playText = h('span', { text: 'Play' });
  const playMore = h('span', { class: 'sr-only' });
  const play = h(
    'button',
    {
      class: 'btn btn-primary play',
      onClick: (event) => {
        // No playable daily on this post: Play goes straight into practice.
        writeRoute(boot && !boot.challenge ? 'practice' : 'launch', Date.now());
        openExpanded(event);
      },
    },
    icon('play'),
    playText,
    playMore
  );
  const ranks = h(
    'button',
    {
      class: 'btn btn-quiet ranks',
      onClick: (event) => {
        writeRoute('leaderboard', Date.now());
        openExpanded(event);
      },
    },
    icon('podium'),
    h('span', { text: 'Ranks' })
  );
  const nextTime = h('time', { text: '—' });
  const next = h('p', { class: 'next', attrs: { title: 'New river in' } }, icon('hourglass'), h('span', { class: 'sr-only', text: 'New river in ' }), nextTime);

  const card = h(
    'article',
    // `data-loading` (until bootstrap answers) shimmers the parts the server fills in, as splash.html's skeleton does.
    { class: 'card', data: { loading: '' }, attrs: { 'aria-labelledby': 'bb-title', 'aria-busy': 'true' } },
    h('header', { class: 'brand' }, icon('beaver'), h('span', { class: 'brand-name', text: 'Beaver Breakaway' }), h('p', { class: 'day' }, icon('calendar'), dayPrefix, dayText)),
    title,
    previewWrap,
    twist,
    status,
    h('div', { class: 'actions' }, play),
    h('div', { class: 'card-foot' }, next, ranks)
  );
  root.replaceChildren(card);
  root.removeAttribute('aria-busy');

  let boot: BootstrapResponse | null = null;
  /** No daily: the past day the primary button practices, once its map has loaded. */
  let alternativeMap: DailyManifest | null = null;
  let drawnSize = 0;
  let frame = 0;
  const redraw = (): void => {
    frame = 0;
    const manifest = boot?.challenge?.manifest ?? alternativeMap ?? (boot ? TRAINING_RIVER : null);
    if (!manifest) return;
    const rect = previewWrap.getBoundingClientRect();
    const size = Math.floor(Math.min(rect.width, rect.height, 420));
    if (size < 48 || size === drawnSize) return;
    drawnSize = size;
    drawMapPreview(canvas, manifest, size, { showCosts: size >= 120 });
    canvas.hidden = false;
    skeleton.remove();
  };
  const observer = new ResizeObserver(() => {
    if (frame === 0) frame = requestAnimationFrame(redraw);
  });
  observer.observe(previewWrap);

  const loaded = (): void => {
    delete card.dataset.loading;
    card.removeAttribute('aria-busy');
  };

  const render = (): void => {
    if (!boot) return;
    loaded();
    const challenge = boot.challenge;
    if (challenge) {
      const { manifest, competition } = challenge;
      dayText.replaceChildren(h('span', { class: 'day-num', text: `#${competition.dailyNumber}` }), ' ', h('span', { text: formatDay(manifest.dayKey) }));
      setText(title, manifest.title);
      setText(twist, manifest.description);
      twist.title = manifest.description;
      canvas.setAttribute('aria-label', describeMap(manifest));
      drawnSize = 0;
      redraw();
    } else {
      // Never an empty box: the training river is what this post offers.
      const copy = noDailyCopy(boot);
      // The badge and the preview's tag say practice; the day tag has nothing to add.
      dayText.closest('.day')?.setAttribute('hidden', '');
      setText(title, copy.title);
      setText(twist, copy.detail);
      // The preview shows what the primary button plays: the past day when one
      // is offered (the training river stands in until its map arrives).
      const tagText = h('span', { text: practiceTag(alternativeMap ? alternativeMap.dayKey : null) });
      canvas.setAttribute('aria-label', alternativeMap ? describeMap(alternativeMap) : 'The training river map');
      previewWrap.replaceChildren(h('span', { class: 'preview-holder' }, canvas, h('span', { class: 'preview-tag' }, icon('leaf'), tagText)));
      drawnSize = 0;
      redraw();
      const alternative = boot.practiceAlternative;
      if (alternative && !alternativeMap) {
        void practiceMap(alternative.dayKey, (day) => api.archiveChallenge(day, { attempts: 2 })).then((manifest) => {
          if (!manifest || boot?.practiceAlternative?.dayKey !== manifest.dayKey) return;
          alternativeMap = manifest;
          setText(tagText, practiceTag(manifest.dayKey));
          canvas.setAttribute('aria-label', describeMap(manifest));
          drawnSize = 0;
          redraw();
        });
      }
    }
    const line = statusLine(boot, clock.now());
    // A logged-out visitor can race live as a guest, unranked (D-046).
    const mode = guestRace(boot) ? 'guest' : line.mode;
    badge.dataset.mode = mode;
    badge.replaceChildren(
      icon(mode === 'ranked' ? 'trophy' : mode === 'guest' ? 'user' : 'leaf'),
      h('span', { text: mode === 'ranked' ? 'Ranked' : mode === 'guest' ? 'Guest' : 'Practice' })
    );
    status.dataset.tone = line.tone;
    chips.replaceChildren(...statusChips(boot, clock.now()).map((c) => chip(c.icon, c.value, c.said, c.tone)));
    setText(statusText, line.detail);
    signIn.hidden = boot.player.signedIn || !challenge || challenge.competition.state !== 'OPEN';
    setText(playText, playLabel(boot));
    if (!challenge) {
      // No ranked wording anywhere for a post without a daily; the preview's tag says which river.
      badge.replaceChildren(icon('leaf'), h('span', { text: 'Practice' }));
      badge.dataset.mode = 'practice';
      status.dataset.tone = 'practice-only';
      chips.replaceChildren();
      setText(statusText, boot.practiceAlternative ? 'A past day, practice only' : 'Never ranked');
      setText(playText, 'Practice');
      setText(playMore, boot.practiceAlternative ? ` “${boot.practiceAlternative.title}”` : ' on the training river');
      ranks.hidden = true;
    }
  };

  // Until the server answers, count down to the next UTC midnight on the device clock.
  let nextDayMs: number | null = dayStartMs(dayKeyOf(clock.now())) + DAY_MS;
  let refetched = false;
  const tick = (): void => {
    if (nextDayMs === null) return;
    const left = nextDayMs - clock.now();
    setText(nextTime, formatDuration(left));
    if (left <= 0 && !refetched) {
      refetched = true;
      void load();
    }
  };
  const timer = window.setInterval(tick, 1000);
  tick();

  const load = async (): Promise<void> => {
    const sentAt = performance.now();
    try {
      boot = await api.bootstrap();
    } catch {
      loaded();
      status.dataset.tone = 'unavailable';
      badge.replaceChildren(icon('offline'), h('span', { text: 'Offline' }));
      badge.dataset.mode = 'practice';
      chips.replaceChildren(chip('refresh', 'Tap Play', 'Tap Play to try again', 'plain'));
      setText(statusText, 'Couldn’t reach the river. Tap Play to try again.');
      if (canvas.hidden) {
        previewWrap.replaceChildren(h('img', { class: 'preview-fallback', attrs: { src: '/assets/help/bank.svg', alt: '' } }));
      }
      return;
    }
    clock.sync(boot.serverNow, sentAt, performance.now());
    nextDayMs = parseIso(boot.nextDayAt);
    refetched = false;
    render();
    tick();
  };
  void load();

  return {
    destroy: () => {
      observer.disconnect();
      window.clearInterval(timer);
      if (frame !== 0) cancelAnimationFrame(frame);
    },
  };
};
