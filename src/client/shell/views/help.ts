import { h, icon } from '../dom.ts';
import { pageClass, type View } from './view.ts';

/**
 * First-time help (GAMEPLAY "Screen requirements"): three short illustrated
 * steps covering move, collect and bank, and spend to build. The copy
 * names only one build binding per device (Space, or the Build button).
 */

export type HelpStep = { image: string; title: string; text: string };

export const helpSteps = (touch: boolean): HelpStep[] => [
  {
    image: '/assets/help/move.svg',
    title: 'Move',
    text: touch
      ? 'Put your thumb down on the left side and drag to steer the beaver.'
      : 'Hold a direction on the on-screen pad, or use WASD or the arrow keys.',
  },
  {
    image: '/assets/help/bank.svg',
    title: 'Collect, then bank',
    text: 'Walk over logs to pick them up (12 at most). Bring them home to the lodge: only banked logs score. Rivers are too deep to swim: walk around or build a bridge.',
  },
  {
    image: '/assets/help/build.svg',
    title: 'Spend to build',
    text: touch
      ? 'At a bridge marker, tap Build to spend logs on a shortcut. Spent logs don’t score.'
      : 'At a bridge marker, press Space to spend logs on a shortcut. Spent logs don’t score.',
  },
];

export const helpView = (options: { touch: boolean; firstTime: boolean; done: () => void }): View => {
  const done = h(
    'button',
    { class: 'btn btn-primary help-done', onClick: () => options.done() },
    icon('check'),
    h('span', { text: options.firstTime ? 'Got it' : 'Back to the river' })
  );
  const el = h(
    'section',
    { class: pageClass('help'), attrs: { 'aria-labelledby': 'help-title' } },
    h('h1', { id: 'help-title', text: 'How to play' }),
    h('p', { class: 'help-lede', text: 'Bank as many logs as you can in 60 seconds.' }),
    h(
      'ol',
      { class: 'help-steps' },
      ...helpSteps(options.touch).map((step, i) =>
        h(
          'li',
          { class: 'help-step' },
          h('img', { attrs: { src: step.image, alt: '', width: '240', height: '150', decoding: 'async' } }),
          h('h2', {}, h('span', { class: 'help-num', text: String(i + 1) }), h('span', { text: step.title })),
          h('p', { text: step.text })
        )
      )
    ),
    done
  );
  return { el, focus: done };
};
