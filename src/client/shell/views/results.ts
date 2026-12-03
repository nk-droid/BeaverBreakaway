import { IDLE_DIRECTION } from '../../../shared/contracts/api.ts';
import { modeBadge } from '../controls.ts';
import { h, icon, setText, type Child } from '../dom.ts';
import { formatDuration, plural } from '../format.ts';
import type { MountResults, ResultsModel } from '../session.ts';

/**
 * Placeholder results screens (A60 owns the finished design). Every state
 * says plainly whether the run is local, pending, verified, practice or
 * unranked, with an icon and words, never colour alone. A60 replaces
 * `mountResults` with the same signature.
 */

type StatusSpec = { label: string; detail: string; icon: 'leaf' | 'clock' | 'refresh' | 'check' | 'alert'; tone: string };

const statusFor = (model: ResultsModel): StatusSpec => {
  const practice = model.result.session.mode === 'practice';
  switch (model.screen) {
    case 'ResultsLocal':
      if (practice) return { label: 'Local result', detail: 'Practice runs are never ranked.', icon: 'leaf', tone: 'practice' };
      return model.result.endedEarly
        ? { label: 'Local only', detail: 'The round stopped early, so it can’t be ranked.', icon: 'alert', tone: 'unranked' }
        : { label: 'Pending', detail: 'Sending your run to be verified…', icon: 'clock', tone: 'pending' };
    case 'Submitting':
      return { label: 'Verifying', detail: 'The river server is replaying your run…', icon: 'clock', tone: 'pending' };
    case 'SubmissionRetry':
      return { label: 'Not confirmed yet', detail: model.error.message, icon: 'refresh', tone: 'retry' };
    case 'ResultsVerified':
      return { label: 'Verified', detail: 'Your run was replayed and accepted.', icon: 'check', tone: 'verified' };
    case 'ResultsUnranked':
      return {
        label: model.reason === 'expired' ? 'Expired · not ranked' : 'Not ranked',
        detail: model.message,
        icon: 'alert',
        tone: 'unranked',
      };
  }
};

const moves = (model: ResultsModel): string => {
  const frames = model.result.frames;
  const active = frames.filter((f) => f.direction !== IDLE_DIRECTION).length;
  const builds = frames.filter((f) => f.build).length;
  return `${plural(frames.length, 'input sample')} recorded, ${active} moving, ${plural(builds, 'build press', 'build presses')}.`;
};

export const mountResults: MountResults = (container, model, actions) => {
  const status = statusFor(model);
  const practice = model.result.session.mode === 'practice';
  const summary = model.result.summary;
  const facts: Child[] = [];
  if (model.screen === 'ResultsVerified') {
    const r = model.receipt;
    facts.push(
      h('p', { class: 'result-score' }, h('b', { text: String(r.score) }), h('span', { text: ` ${r.score === 1 ? 'log' : 'logs'} banked` })),
      h('p', { text: `Best haul ${r.bestHaul} · ${plural(r.bridgesBuilt, 'bridge')} built · personal best ${r.personalBest}${r.improved ? ' (new!)' : ''}` })
    );
  } else if (summary) {
    facts.push(
      h('p', { class: 'result-score' }, h('b', { text: String(summary.score) }), h('span', { text: ` ${summary.score === 1 ? 'log' : 'logs'} banked` })),
      h('p', { text: `Best haul ${summary.bestHaul} · ${plural(summary.bridgesBuilt, 'bridge')} built` })
    );
  } else {
    facts.push(h('p', { class: 'result-note', text: `Score appears here once the game engine is connected. ${moves(model)}` }));
  }

  const buttons: HTMLButtonElement[] = [];
  if (model.screen === 'SubmissionRetry') {
    buttons.push(h('button', { class: 'btn btn-primary', onClick: () => actions.retry() }, icon('refresh'), h('span', { text: 'Try again now' })));
  }
  if (model.screen === 'ResultsVerified') {
    buttons.push(h('button', { class: 'btn btn-primary', onClick: () => actions.toLeaderboard() }, icon('podium'), h('span', { text: 'Leaderboard' })));
  }
  if (model.screen === 'ResultsLocal' && practice) {
    buttons.push(h('button', { class: 'btn btn-primary', onClick: () => actions.playAgain() }, icon('refresh'), h('span', { text: 'Practice again' })));
  }
  const local = model.screen === 'ResultsLocal';
  if (local ? practice || model.result.endedEarly : model.screen !== 'Submitting' && model.screen !== 'SubmissionRetry') {
    buttons.push(h('button', { class: 'btn', onClick: () => actions.toLaunch() }, icon('back'), h('span', { text: 'Back to the lodge' })));
  }

  const retryLine = h('p', { class: 'result-retry' });
  let timer = 0;
  if (model.screen === 'SubmissionRetry' && model.autoRetryAtMs !== null) {
    const at = model.autoRetryAtMs;
    const tick = (): void => setText(retryLine, `Trying again in ${formatDuration(at - performance.now())}…`);
    tick();
    timer = window.setInterval(tick, 250);
  }

  const el = h(
    'section',
    { class: 'page page-results', data: { screen: model.screen, tone: status.tone }, attrs: { 'aria-labelledby': 'results-title' } },
    h('div', { class: 'results-head' }, modeBadge(model.result.session.mode), h('h1', { id: 'results-title', text: model.result.endedEarly ? 'Round ended' : 'Time’s up!' })),
    h('p', { class: 'result-status', role: 'status', data: { tone: status.tone } }, icon(status.icon), h('b', { text: status.label }), h('span', { text: status.detail })),
    ...facts,
    model.screen === 'SubmissionRetry' ? retryLine : null,
    model.screen === 'Submitting' ? h('div', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }) : null,
    h('div', { class: 'results-actions' }, ...buttons)
  );
  container.replaceChildren(el);
  buttons[0]?.focus();
  return {
    destroy: () => {
      window.clearInterval(timer);
      el.remove();
    },
  };
};
