import { TRAINING_RIVER } from '../../game/trainingRiver.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText, type Child } from '../dom.ts';
import { formatDuration, plural } from '../format.ts';
import { copyText, currentPostId, shareSheet } from '../platform.ts';
import { resultNumbers, resultStatus } from '../results-model.ts';
import { drawRoute, traceRoute } from '../route.ts';
import type { MountResults, ResultsModel, Standing } from '../session.ts';
import { postUrlFor, practiceShare, verifiedShare, type SharePayload } from '../share.ts';

/**
 * Results (GAMEPLAY "Screen requirements": local and verified results).
 * Every state names itself in words with an icon (practice, pending,
 * verifying, not confirmed, verified, expired, void, not ranked). Only the
 * verified screen shows server numbers, rank and streak, and only it offers
 * a ranked share; local numbers are always captioned as local.
 */

const statChip = (name: 'log' | 'bridge' | 'trophy' | 'podium' | 'flame' | 'star', label: string, value: string, extra = ''): HTMLElement =>
  h('div', { class: `result-chip ${extra}`.trim() }, icon(name), h('span', { class: 'result-chip-label', text: label }), h('b', { text: value }));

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

export const mountResults: MountResults = (container, model, actions, context) => {
  const status = resultStatus(model);
  const numbers = resultNumbers(model);
  const session = model.result.session;
  const practice = session.mode === 'practice';
  const manifest = session.manifest;
  const verified = model.screen === 'ResultsVerified';

  // Route thumbnail from the transcript, replayed with the shared engine.
  const thumb = h('canvas', { class: 'map-preview result-route', role: 'img' });
  const thumbWrap = h('figure', { class: 'result-thumb' }, thumb, h('figcaption', { text: 'Your route' }));
  let drawn = 0;
  const trace = model.result.frames.length > 0 ? traceRoute(manifest, model.result.frames) : null;
  thumb.setAttribute(
    'aria-label',
    trace
      ? `Your route on ${manifest.title}: ${plural(trace.deposits.length, 'deposit')}${trace.openBridges.size > 0 ? `, ${plural(trace.openBridges.size, 'bridge')} built` : ''}.`
      : `Map of ${manifest.title}`
  );
  const drawThumb = (): void => {
    const size = Math.floor(Math.min(thumbWrap.clientWidth || 180, 260));
    if (size < 80 || size === drawn) return;
    drawn = size;
    if (trace) drawRoute(thumb, manifest, trace, size);
  };

  const score = numbers.score;
  const scoreBlock = h(
    'div',
    { class: 'result-score', data: { source: status.scoreSource } },
    h('b', { class: 'result-number', text: score === null ? '–' : String(score) }),
    h('span', { class: 'result-caption', text: status.scoreCaption })
  );
  const stats = h(
    'div',
    { class: 'result-stats' },
    statChip('log', 'Best haul', numbers.bestHaul === null ? '–' : String(numbers.bestHaul)),
    statChip('bridge', 'Bridges built', numbers.bridgesBuilt === null ? '–' : String(numbers.bridgesBuilt))
  );

  // Verified: personal best now, rank and streak read back from the server.
  const standingRow = h('div', { class: 'result-standing', role: 'status' });
  let standing: Standing | null = null;
  if (verified) {
    const r = model.receipt;
    standingRow.append(
      statChip('trophy', 'Your best', String(r.personalBest), r.improved ? 'is-new' : ''),
      h('p', { class: 'result-loading', text: 'Checking your rank…' })
    );
    void actions.standing().then((s) => {
      standing = s;
      standingRow.replaceChildren(statChip('trophy', 'Your best', String(r.personalBest), r.improved ? 'is-new' : ''));
      if (s?.rank != null && s.participants > 0) standingRow.append(statChip('podium', 'Rank', `${s.rank} of ${s.participants}`));
      else standingRow.append(statChip('podium', 'Rank', 'updating'));
      if (s?.streak && s.streak.current > 0) standingRow.append(statChip('flame', 'Streak', plural(s.streak.current, 'day')));
    });
  }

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
  if (verified || (practice && model.result.summary && context.boot?.features.share !== false)) {
    const share = h('button', { class: 'btn' }, icon('share'), h('span', { text: 'Share' }));
    share.addEventListener('click', () => {
      const payload = sharePayload();
      if (!payload) return;
      void shareSheet(payload.title, payload.text).then((ok) => {
        if (!ok) setText(shareStatus, 'Sharing isn’t available here. Use Copy instead.');
      });
    });
    const copy = h('button', { class: 'btn' }, icon('copy'), h('span', { text: 'Copy result' }));
    copy.addEventListener('click', () => {
      const payload = sharePayload();
      if (!payload) return;
      void copyText(payload.text).then((ok) => setText(shareStatus, ok ? 'Copied. Paste it anywhere.' : 'Couldn’t copy here.'));
    });
    shareButtons.push(share, copy);
  }

  const buttons: Child[] = [];
  const primary = (el: HTMLButtonElement): HTMLButtonElement => {
    el.classList.add('btn-primary');
    return el;
  };
  switch (model.screen) {
    case 'SubmissionRetry':
      buttons.push(primary(h('button', { class: 'btn', onClick: () => actions.retry() }, icon('refresh'), h('span', { text: 'Try again now' }))));
      break;
    case 'ResultsVerified':
      buttons.push(
        primary(h('button', { class: 'btn', onClick: () => actions.toLeaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' }))),
        ...shareButtons,
        h('button', { class: 'btn', onClick: () => actions.playRanked() }, icon('refresh'), h('span', { text: 'Play again' }))
      );
      break;
    case 'ResultsLocal':
      if (practice) {
        buttons.push(
          primary(h('button', { class: 'btn', onClick: () => actions.playAgain() }, icon('refresh'), h('span', { text: 'Practice again' }))),
          ...shareButtons
        );
      }
      break;
    case 'ResultsUnranked':
      buttons.push(h('button', { class: 'btn', onClick: () => actions.toLeaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' })));
      break;
    case 'Submitting':
      break;
  }
  const settled = model.screen !== 'Submitting' && model.screen !== 'SubmissionRetry' && !(model.screen === 'ResultsLocal' && !practice && !model.result.endedEarly);
  if (settled) buttons.push(h('button', { class: 'btn', onClick: () => actions.toLaunch() }, icon('back'), h('span', { text: 'Back to the lodge' })));

  const retryLine = h('p', { class: 'result-retry' });
  let timer = 0;
  if (model.screen === 'SubmissionRetry' && model.autoRetryAtMs !== null) {
    const at = model.autoRetryAtMs;
    const tick = (): void => setText(retryLine, `Sending again in ${formatDuration(at - performance.now())}…`);
    tick();
    timer = window.setInterval(tick, 250);
  }

  const improved = verified && model.receipt.improved;
  const title = improved ? 'New personal best!' : model.result.endedEarly ? 'Round ended' : 'Time’s up!';
  const el = h(
    'section',
    { class: 'page page-results', data: { screen: model.screen, tone: status.tone }, attrs: { 'aria-labelledby': 'results-title' } },
    improved && !context.reducedMotion() ? celebration() : null,
    h(
      'div',
      { class: 'results-head' },
      modeBadge(session.mode),
      h('h1', { id: 'results-title' }, improved ? icon('star') : null, h('span', { text: title })),
      h('p', {
        class: 'results-day',
        text: manifest.challengeId === TRAINING_RIVER.challengeId ? 'The Training River · practice only' : `Daily #${manifest.dailyNumber} · ${manifest.title}`,
      })
    ),
    h('p', { class: 'result-status', role: 'status', data: { tone: status.tone } }, icon(status.icon), h('b', { text: status.label }), h('span', { text: status.detail })),
    h('div', { class: 'results-body' }, thumbWrap, h('div', { class: 'results-numbers' }, scoreBlock, stats, verified ? standingRow : null)),
    model.screen === 'SubmissionRetry' ? retryLine : null,
    model.screen === 'Submitting' ? h('div', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }) : null,
    buttons.length > 0 ? h('div', { class: 'results-actions' }, ...buttons) : null,
    shareStatus
  );
  container.replaceChildren(el);
  const observer = new ResizeObserver(() => drawThumb());
  observer.observe(thumbWrap);
  drawThumb();
  const focusTarget = el.querySelector<HTMLButtonElement>('.results-actions .btn-primary') ?? el.querySelector<HTMLButtonElement>('.results-actions .btn');
  focusTarget?.focus({ preventScroll: true });
  return {
    destroy: () => {
      observer.disconnect();
      window.clearInterval(timer);
      el.remove();
    },
  };
};

export type { ResultsModel };
