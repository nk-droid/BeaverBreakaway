import { TRAINING_RIVER } from '../../game/trainingRiver.ts';
import { chip, medal } from '../chips.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText, type Child } from '../dom.ts';
import { formatDuration, plural, rankedAvailability } from '../format.ts';
import type { IconName } from '../icons.ts';
import { ApiRequestError } from '../api.ts';
import { copyText, currentPostId } from '../platform.ts';
import { formatClock, resultDetails, resultStatus, type ResultDetails } from '../results-model.ts';
import { drawRoute, traceRoute, type RouteTrace } from '../route.ts';
import type { MountResults, ResultsModel, Standing } from '../session.ts';
import { postUrlFor, practiceShare, verifiedShare, type SharePayload } from '../share.ts';

/**
 * Results (GAMEPLAY "Screen requirements": local and verified results).
 * Every state names itself in words with an icon (practice, pending,
 * verifying, not confirmed, verified, expired, void, not ranked). Only the
 * verified screen shows server numbers, rank and streak, and only it offers
 * a ranked share; local numbers are always captioned as local.
 *
 * The route map, the cards, the haul timeline and Watch replay all come from
 * replaying the transcript with the shared engine on this device, the same
 * way for practice and verified rounds; the replay never talks to a server.
 * On wide screens the map takes the left half and the results the right;
 * on phones and portrait tablets they stack.
 */

const card = (name: IconName, label: string, value: string, sub?: string): HTMLElement =>
  h(
    'div',
    { class: 'result-card' },
    icon(name),
    h('span', { class: 'result-card-label', text: label }),
    h('b', { class: 'result-card-value', text: value }, sub ? h('small', { text: sub }) : null)
  );

/** A gentle fall of leaves and logs for a verified personal best (skipped under reduced motion). */
const celebration = (): HTMLElement => {
  const layer = h('div', { class: 'celebrate', attrs: { 'aria-hidden': 'true' } });
  for (let i = 0; i < 18; i += 1) {
    const piece = h('span', { class: `confetti confetti-${i % 3}` });
    piece.style.setProperty('--x', `${(i * 37) % 100}%`);
    piece.style.setProperty('--delay', `${(i % 6) * 120}ms`);
    piece.style.setProperty('--drift', `${((i * 53) % 60) - 30}px`);
    piece.style.setProperty('--spin', `${((i * 97) % 360) - 180}deg`);
    layer.append(piece);
  }
  return layer;
};

const SVG = 'http://www.w3.org/2000/svg';
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, text?: string): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
};

/** The minute at a glance: a bead per deposit sized by its haul, and a marker for each bridge built. */
const timeline = (details: ResultDetails): HTMLElement => {
  const { deposits, builds, durationMs } = details.timeline;
  const W = 300;
  const x = (ms: number): number => 8 + ((W - 16) * Math.min(durationMs, Math.max(0, ms))) / durationMs;
  const chart = svg('svg', { viewBox: `0 0 ${W} 46`, class: 'timeline-chart', 'aria-hidden': 'true' });
  chart.append(svg('rect', { x: 8, y: 27, width: W - 16, height: 6, rx: 3, class: 'timeline-track' }));
  for (const at of [0, 15_000, 30_000, 45_000, 60_000]) {
    chart.append(svg('rect', { x: x(at) - 0.75, y: 25, width: 1.5, height: 10, class: 'timeline-tick' }));
    if (at % 30_000 === 0) chart.append(svg('text', { x: x(at), y: 45, class: 'timeline-label', 'text-anchor': at === 0 ? 'start' : at === durationMs ? 'end' : 'middle' }, formatClock(at)));
  }
  for (const b of builds) {
    const bx = x(b.atMs);
    chart.append(svg('path', { d: `M${bx - 7} 22 q7 -9 14 0 M${bx - 7} 22 h14 M${bx - 4} 22 v-3 M${bx} 22 v-4.5 M${bx + 4} 22 v-3`, class: 'timeline-bridge' }));
  }
  let lastLabel = -100;
  for (const d of deposits) {
    const dx = x(d.atMs);
    const r = Math.min(11, 3.5 + d.count * 0.6);
    chart.append(svg('circle', { cx: dx, cy: 30, r, class: 'timeline-bead' }));
    if (dx - lastLabel > 22) {
      chart.append(svg('text', { x: dx, y: 30 - r - 3, class: 'timeline-count', 'text-anchor': 'middle' }, `+${d.count}`));
      lastLabel = dx;
    }
  }
  const said = [
    deposits.length > 0 ? `${plural(deposits.length, 'deposit')}: ${deposits.map((d) => `+${d.count} at ${formatClock(d.atMs)}`).join(', ')}` : 'no deposits',
    ...builds.map((b) => `a bridge built at ${formatClock(b.atMs)}`),
  ].join('; ');
  return h('figure', { class: 'result-timeline', role: 'img', label: `Your minute: ${said}.` }, h('figcaption', { text: 'Your minute' }), chart);
};

type Replay = { draw(tick: number): void; ticks: number };

export const mountResults: MountResults = (container, model, actions, context) => {
  const status = resultStatus(model);
  const session = model.result.session;
  const practice = session.mode === 'practice';
  const manifest = session.manifest;
  const verified = model.screen === 'ResultsVerified';
  const reduced = (): boolean => context.reducedMotion();

  const trace: RouteTrace | null = model.result.frames.length > 0 ? traceRoute(manifest, model.result.frames) : null;
  const details = resultDetails(model, trace);

  // ------------------------------------------------------------ route map and replay
  const routeCanvas = h('canvas', { class: 'map-preview result-route', role: 'img' });
  routeCanvas.setAttribute(
    'aria-label',
    trace
      ? `Your route on ${manifest.title}: ${plural(trace.deposits.length, 'deposit')}${trace.openBridges.size > 0 ? `, ${plural(trace.openBridges.size, 'bridge')} built` : ''}.`
      : `Map of ${manifest.title}`
  );
  const replayCanvas = h('canvas', { class: 'map-preview replay-canvas', attrs: { 'aria-hidden': 'true' }, hidden: true });
  const hudTime = h('span', { class: 'replay-time', text: '1:00' });
  const hudBanked = h('span', { class: 'replay-banked', text: '0' });
  const hud = h('div', { class: 'replay-hud', hidden: true }, icon('clock'), hudTime, icon('lodge'), hudBanked);
  const stage = h('div', { class: 'route-stage', data: { replay: 'idle' } }, routeCanvas, replayCanvas, hud);

  const watch = h('button', { class: 'btn replay-watch' }, icon('play'), h('span', { text: 'Replay' }));
  const playPause = h('button', { class: 'btn btn-quiet replay-toggle', attrs: { 'aria-label': 'Pause replay' } }, icon('pause'));
  const scrub = h('input', { class: 'replay-scrub', attrs: { type: 'range', min: '0', max: String(Math.max(0, (trace?.ticks ?? 1) - 1)), value: '0', 'aria-label': 'Replay position' } });
  const speeds = [4, 8, 1, 2];
  let speedIndex = 0;
  const speed = h('button', { class: 'btn btn-quiet replay-speed', attrs: { 'aria-label': 'Replay speed' }, text: '4×' });
  const done = h('button', { class: 'btn btn-quiet replay-done' }, icon('close'), h('span', { text: 'Route' }));
  const controls = h('div', { class: 'replay-controls', hidden: true }, playPause, scrub, speed, done);
  const legend = h(
    'p',
    { class: 'route-legend' },
    h('span', { class: 'legend-empty', text: 'empty' }),
    h('span', { class: 'legend-full', text: 'carrying' }),
    h('span', { class: 'legend-bank', text: 'banked' })
  );
  const staticNote = h('p', { class: 'replay-note', hidden: true }, icon('motion'), h('span', { text: 'Reduced motion: still route' }));
  const bar = h('div', { class: 'replay-bar' }, trace ? watch : null, controls, legend);
  const mapFigure = h('figure', { class: 'results-map' }, stage, bar, staticNote);

  let replay: Replay | null = null;
  let replayTick = 0;
  let playing = false;
  let raf = 0;
  let lastFrame = 0;
  let mapSize = 0;
  const zoom = (): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--page-zoom')) || 1;
  const dpr = (): number => Math.min(3, (globalThis.devicePixelRatio || 1) * zoom());

  const showTick = (tick: number): void => {
    if (!trace || !replay) return;
    replayTick = Math.max(0, Math.min(trace.ticks - 1, tick));
    const t = Math.floor(replayTick);
    replay.draw(t);
    scrub.value = String(t);
    // The round clock as the game showed it: time left of the minute.
    setText(hudTime, formatClock(((1800 - 1 - t) * 1000) / 30));
    setText(hudBanked, String(trace.score[t] ?? 0));
    stage.dataset.tick = String(t);
    stage.dataset.score = String(trace.score[t] ?? 0);
  };
  const setPlaying = (on: boolean): void => {
    playing = on;
    playPause.replaceChildren(icon(on ? 'pause' : 'play'));
    playPause.setAttribute('aria-label', on ? 'Pause replay' : 'Play replay');
    stage.dataset.replay = on ? 'playing' : trace && replayTick >= trace.ticks - 1 ? 'ended' : 'paused';
    cancelAnimationFrame(raf);
    if (on) {
      lastFrame = performance.now();
      raf = requestAnimationFrame(step);
    }
  };
  const step = (now: number): void => {
    if (!playing || !trace) return;
    const dt = Math.min(100, now - lastFrame);
    lastFrame = now;
    showTick(replayTick + (dt / 1000) * 30 * speeds[speedIndex]!);
    if (replayTick >= trace.ticks - 1) {
      setPlaying(false);
      return;
    }
    raf = requestAnimationFrame(step);
  };
  const buildReplay = async (): Promise<Replay | null> => {
    if (!trace) return null;
    try {
      const module = await import('../../game/art/replay.ts');
      return module.createReplay(replayCanvas, manifest, trace, mapSize, dpr());
    } catch {
      return null;
    }
  };
  const openReplay = async (): Promise<void> => {
    if (!trace) return;
    if (reduced()) {
      // Reduced motion: the static route is the replay.
      staticNote.hidden = false;
      stage.dataset.replay = 'static';
      stage.dataset.tick = String(trace.ticks - 1);
      stage.dataset.score = String(trace.score[trace.ticks - 1] ?? 0);
      return;
    }
    el.classList.add('is-replaying');
    fit();
    replay = await buildReplay();
    if (!replay) {
      el.classList.remove('is-replaying');
      return;
    }
    routeCanvas.hidden = true;
    replayCanvas.hidden = false;
    hud.hidden = false;
    watch.hidden = true;
    legend.hidden = true;
    controls.hidden = false;
    showTick(0);
    setPlaying(true);
    playPause.focus({ preventScroll: true });
  };
  const closeReplay = (): void => {
    setPlaying(false);
    replay = null;
    el.classList.remove('is-replaying');
    routeCanvas.hidden = false;
    replayCanvas.hidden = true;
    hud.hidden = true;
    controls.hidden = true;
    watch.hidden = false;
    legend.hidden = false;
    stage.dataset.replay = 'idle';
    fit();
    watch.focus({ preventScroll: true });
  };
  watch.addEventListener('click', () => void openReplay());
  playPause.addEventListener('click', () => {
    if (!trace) return;
    if (!playing && replayTick >= trace.ticks - 1) showTick(0);
    setPlaying(!playing);
  });
  scrub.addEventListener('input', () => {
    showTick(Number(scrub.value));
    setPlaying(false);
  });
  speed.addEventListener('click', () => {
    speedIndex = (speedIndex + 1) % speeds.length;
    setText(speed, `${speeds[speedIndex]}×`);
  });
  done.addEventListener('click', () => closeReplay());

  // ------------------------------------------------------------ score, cards, timeline
  const score = details.score;
  const scoreNumber = h('b', { class: 'result-number', text: score === null ? '–' : String(score) });
  if (score !== null && score > 0 && !reduced()) {
    // A quick count-up drawn by CSS over the real number, which stays in the text.
    scoreNumber.classList.add('is-counting');
    scoreNumber.style.setProperty('--score', String(score));
  }
  const scoreBlock = h(
    'div',
    { class: `result-score ${!reduced() && score ? 'is-shining' : ''}`.trim(), data: { source: status.scoreSource } },
    scoreNumber,
    h('span', { class: 'result-caption', text: status.scoreCaption })
  );
  const dash = '–';
  const cards = h(
    'div',
    { class: 'result-cards' },
    card('log', 'Best haul', details.bestHaul === null ? dash : String(details.bestHaul)),
    card('lodge', 'Trips', String(details.trips)),
    card('bridge', 'Bridges', details.bridgesBuilt === null ? dash : String(details.bridgesBuilt), details.logsSpent > 0 ? ` (−${details.logsSpent})` : undefined),
    card('clock', '1st bank', details.firstDepositMs === null ? dash : formatClock(details.firstDepositMs)),
    card('hand', 'Collected', `${details.collected}`, ` of ${details.totalLogs}`)
  );
  // Logs still carried at the end: a short warning chip; the sentence is for screen readers and the tooltip.
  const note = details.carriedNote
    ? h(
        'p',
        { class: 'result-note', attrs: { title: details.carriedNote } },
        icon('alert'),
        h('span', { attrs: { 'aria-hidden': 'true' }, text: `${details.carriedAtEnd} not banked` }),
        h('span', { class: 'sr-only', text: details.carriedNote })
      )
    : null;

  // Verified: the personal best joins the cards; rank and streak are read back from the server.
  const standingRow = h('div', { class: 'result-standing', role: 'status' });
  let standing: Standing | null = null;
  if (verified) {
    const r = model.receipt;
    const best = card('star', 'Best', String(r.personalBest), r.improved ? ' New!' : undefined);
    if (r.improved) best.classList.add('is-new');
    cards.append(best);
    standingRow.append(h('p', { class: 'result-loading', text: 'Checking rank…' }));
    void actions.standing().then((s) => {
      standing = s;
      standingRow.replaceChildren();
      // The shared rank as a medal with the participant count; never a percentile.
      if (s?.rank != null && s.participants > 0) {
        standingRow.append(
          h('div', { class: 'result-rank' }, medal(s.rank, `Rank ${s.rank} of ${s.participants}`), h('b', { attrs: { 'aria-hidden': 'true' }, text: `of ${s.participants}` }))
        );
      } else standingRow.append(chip('podium', 'Updating', 'Rank updating', 'plain'));
      if (s?.streak && s.streak.current > 0) standingRow.append(chip('flame', String(s.streak.current), `Streak: ${plural(s.streak.current, 'day')}`, 'gold'));
    });
  }

  // ------------------------------------------------------------ actions
  const shareStatus = h('p', { class: 'share-status', role: 'status' });
  const sharePayload = (): SharePayload | null => {
    const boot = context.boot;
    const shareContext = {
      title: manifest.title,
      dailyNumber: manifest.dailyNumber,
      postUrl: postUrlFor(boot?.post?.postId ?? currentPostId()),
    };
    if (verified) return verifiedShare(model.receipt, standing, shareContext);
    if (practice && model.result.summary) return practiceShare(model.result.summary, shareContext);
    return null;
  };
  const shareButtons: HTMLButtonElement[] = [];
  if (verified) {
    const receipt = model.receipt;
    const share = h('button', { class: 'btn' }, icon('share'), h('span', { text: 'Share' }));
    const labelEl = share.querySelector('span');
    share.addEventListener('click', () => {
      if (share.disabled || !actions.share) return;
      share.disabled = true;
      if (labelEl) labelEl.textContent = 'Posting…';
      setText(shareStatus, '');
      void actions
        .share(receipt.challengeId, manifest.dayKey)
        .then(() => {
          if (labelEl) labelEl.textContent = 'Shared!';
          setText(shareStatus, 'Posted to thread!');
        })
        .catch((error: unknown) => {
          if (error instanceof ApiRequestError && error.code === 'CONFLICT') {
            if (labelEl) labelEl.textContent = 'Shared!';
            setText(shareStatus, 'Already shared on this thread.');
            return;
          }
          share.disabled = false;
          if (labelEl) labelEl.textContent = 'Share';
          setText(shareStatus, error instanceof Error ? error.message : 'Couldn’t post right now.');
        });
    });
    const copy = h('button', { class: 'btn', attrs: { 'aria-label': 'Copy result' } }, icon('copy'), h('span', { text: 'Copy' }));
    copy.addEventListener('click', () => {
      const payload = sharePayload();
      if (!payload) return;
      void copyText(payload.text).then((ok) => setText(shareStatus, ok ? 'Copied!' : 'Couldn’t copy here.'));
    });
    shareButtons.push(share, copy);
  } else if (practice && model.result.summary && context.boot?.features.share !== false) {
    const copy = h('button', { class: 'btn', attrs: { 'aria-label': 'Copy result' } }, icon('copy'), h('span', { text: 'Copy' }));
    copy.addEventListener('click', () => {
      const payload = sharePayload();
      if (!payload) return;
      void copyText(payload.text).then((ok) => setText(shareStatus, ok ? 'Copied!' : 'Couldn’t copy here.'));
    });
    shareButtons.push(copy);
  }

  const buttons: Child[] = [];
  const primary = (b: HTMLButtonElement): HTMLButtonElement => {
    b.classList.add('btn-primary');
    return b;
  };
  switch (model.screen) {
    case 'SubmissionRetry':
      buttons.push(primary(h('button', { class: 'btn', onClick: () => actions.retry() }, icon('refresh'), h('span', { text: 'Retry now' }))));
      break;
    case 'ResultsVerified':
      buttons.push(
        primary(h('button', { class: 'btn', onClick: () => actions.toLeaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' }))),
        ...shareButtons,
        h('button', { class: 'btn', attrs: { 'aria-label': 'Play again' }, onClick: () => actions.playRanked() }, icon('refresh'), h('span', { text: 'Again' }))
      );
      break;
    case 'ResultsLocal':
      if (practice) {
        buttons.push(primary(h('button', { class: 'btn', onClick: () => actions.playAgain() }, icon('refresh'), h('span', { text: 'Practice again' }))));
        // Today's ranked daily is open on this post: offer it straight from practice.
        const boot = context.boot;
        if (boot && rankedAvailability(boot).ranked) {
          buttons.push(h('button', { class: 'btn', attrs: { 'aria-label': 'Play today’s ranked run' }, onClick: () => actions.playRanked() }, icon('trophy'), h('span', { text: 'Ranked' })));
        }
        buttons.push(...shareButtons);
      }
      break;
    case 'ResultsUnranked':
      buttons.push(h('button', { class: 'btn', onClick: () => actions.toLeaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' })));
      break;
    case 'Submitting':
      break;
  }
  const settled = model.screen !== 'Submitting' && model.screen !== 'SubmissionRetry' && !(model.screen === 'ResultsLocal' && !practice && !model.result.endedEarly);
  if (settled) buttons.push(h('button', { class: 'btn', attrs: { 'aria-label': 'Back to the lodge' }, onClick: () => actions.toLaunch() }, icon('back'), h('span', { text: 'Back' })));

  const retryLine = h('p', { class: 'result-retry' });
  let timer = 0;
  if (model.screen === 'SubmissionRetry' && model.autoRetryAtMs !== null) {
    const at = model.autoRetryAtMs;
    const tick = (): void => setText(retryLine, `Retrying in ${formatDuration(at - performance.now())}…`);
    tick();
    timer = window.setInterval(tick, 250);
  }

  const improved = verified && model.receipt.improved;
  const title = improved ? 'New personal best!' : model.result.endedEarly ? 'Round ended' : 'Time’s up!';
  const side = h(
    'div',
    { class: 'results-side' },
    h(
      'div',
      { class: 'results-head' },
      modeBadge(session.mode),
      h('h1', { id: 'results-title' }, improved ? icon('star') : null, h('span', { text: title })),
      h('p', {
        class: 'results-day',
        text: manifest.challengeId === TRAINING_RIVER.challengeId ? 'The Training River (practice only)' : `Daily #${manifest.dailyNumber} — ${manifest.title}`,
      })
    ),
    // The state as a stamp: icon and word. Its detail is shown only when it tells the player something to know (not confirmed, not ranked).
    h(
      'p',
      // Practice already wears its badge in the head, so its stamp is for screen readers only.
      { class: `result-status${status.tone === 'practice' ? ' sr-only' : ''}`, role: 'status', data: { tone: status.tone }, attrs: { title: status.detail } },
      icon(status.icon),
      h('b', { text: status.label }),
      h('span', { class: status.tone === 'retry' || status.tone === 'unranked' ? 'result-status-detail' : 'sr-only', text: status.detail })
    ),
    h('div', { class: 'results-summary' }, scoreBlock, cards),
    note,
    trace ? timeline(details) : null,
    verified ? standingRow : null,
    model.screen === 'SubmissionRetry' ? retryLine : null,
    model.screen === 'Submitting' ? h('div', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }) : null,
    buttons.length > 0 ? h('div', { class: 'results-actions' }, ...buttons) : null,
    shareStatus
  );
  const el = h(
    'section',
    { class: 'page page-results', data: { screen: model.screen, tone: status.tone }, attrs: { 'aria-labelledby': 'results-title' } },
    improved && !reduced() ? celebration() : null,
    mapFigure,
    side
  );
  container.replaceChildren(el);

  // ------------------------------------------------------------ sizing
  /** The map is as large as the layout allows: half the card when wide, beside the score on phones, full width while replaying there. */
  const fit = (): void => {
    const style = getComputedStyle(el);
    const layout = style.getPropertyValue('--results-layout').trim();
    el.classList.toggle('is-wide', layout === 'wide');
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const innerW = el.clientWidth - padX;
    let size: number;
    if (layout === 'wide') {
      const extras = bar.offsetHeight + (staticNote.hidden ? 0 : staticNote.offsetHeight) + 10;
      size = Math.min(innerW * 0.5, el.clientHeight - padY - extras);
    } else if (layout === 'tall') {
      size = Math.min(innerW, (window.innerHeight * 0.31) / zoom());
    } else if (el.classList.contains('is-replaying')) {
      size = Math.min(innerW, 420);
    } else {
      size = Math.min(innerW * 0.46, 230);
    }
    size = Math.max(96, Math.floor(size));
    if (size === mapSize) return;
    mapSize = size;
    el.style.setProperty('--map-size', `${size}px`);
    if (trace) drawRoute(routeCanvas, manifest, trace, size);
    if (replay) {
      void buildReplay().then((r) => {
        if (!r || !replay) return;
        replay = r;
        showTick(replayTick);
      });
    }
  };
  const observer = new ResizeObserver(() => fit());
  observer.observe(el);
  fit();
  const focusTarget = el.querySelector<HTMLButtonElement>('.results-actions .btn-primary') ?? el.querySelector<HTMLButtonElement>('.results-actions .btn');
  focusTarget?.focus({ preventScroll: true });
  return {
    destroy: () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
      el.remove();
    },
  };
};

export type { ResultsModel };
