import { chip } from '../chips.ts';
import { h, icon } from '../dom.ts';
import type { IconName } from '../icons.ts';
import { pageClass, type View } from './view.ts';

/**
 * First-time help (GAMEPLAY "Screen requirements"): three illustrated steps
 * covering move, collect and bank, and spend to build, each a picture and
 * a few words. The copy names only one build binding per device (Space, or
 * the Build button). The full rules sit one tap away behind Rules, so the
 * first look stays pictures.
 */

export type HelpStep = { image: string; title: string; text: string; badge?: { icon: IconName; value: string; said: string } };

export const helpSteps = (touch: boolean, pad = false): HelpStep[] => [
  {
    image: '/assets/help/move.svg',
    title: 'Move',
    text: pad ? 'Hold a direction on the pad' : touch ? 'Drag the bottom joystick' : 'Arrow keys or WASD',
  },
  {
    image: '/assets/help/bank.svg',
    title: 'Collect, then bank',
    text: 'Only logs banked at home score',
    badge: { icon: 'log', value: '12 max', said: 'You carry 12 logs at most.' },
  },
  {
    image: '/assets/help/build.svg',
    title: 'Spend to build',
    text: pad ? 'Tap Build at a bridge marker' : touch ? 'Double-tap joystick at a bridge marker' : 'Press Space at a bridge marker',
  },
];

/** Every rule in a sentence, for the Rules panel (and screen readers). */
export const RULES: readonly { icon: IconName; text: string }[] = [
  { icon: 'clock', text: 'Bank as many logs as you can in 60 seconds. Each banked log is one point.' },
  { icon: 'log', text: 'Walk over logs to pick them up. You carry 12 at most; a full train leaves logs on the ground.' },
  { icon: 'lodge', text: 'Walk into the lodge yard to bank every log you carry at once.' },
  { icon: 'alert', text: 'Logs still on your back when time runs out don’t count.' },
  { icon: 'bridge', text: 'Rivers are too deep to swim. Walk around, or spend logs on a bridge at its marker. Spent logs don’t score.' },
  { icon: 'users', text: 'Live races: up to 8 beavers share the logs and the bridges, with a new round every minute. Your best match today is your leaderboard score.' },
  { icon: 'bump', text: 'Bump a beaver carrying logs and up to 3 fly loose for anyone to grab. No bumps near the lodge.' },
  { icon: 'podium', text: 'Ties share a rank. Practice runs are never ranked.' },
];

export const helpView = (options: { touch: boolean; pad?: boolean; firstTime: boolean; done: () => void }): View => {
  const done = h(
    'button',
    { class: 'btn btn-primary help-done', onClick: () => options.done() },
    icon(options.firstTime ? 'check' : 'back'),
    h('span', { text: options.firstTime ? 'Got it' : 'Back' })
  );
  const steps = h(
    'ol',
    { class: 'help-steps', id: 'help-steps' },
    ...helpSteps(options.touch || !!options.pad, options.pad).map((step, i) =>
      h(
        'li',
        { class: 'help-step' },
        h(
          'div',
          { class: 'help-art' },
          h('img', { attrs: { src: step.image, alt: '', width: '240', height: '150', decoding: 'async' } }),
          h('span', { class: 'help-num', text: String(i + 1), attrs: { 'aria-hidden': 'true' } }),
          step.badge ? chip(step.badge.icon, step.badge.value, step.badge.said, 'gold', 'help-badge') : null
        ),
        h('h2', { text: step.title }),
        h('p', { text: step.text })
      )
    )
  );
  const rules = h(
    'ul',
    { class: 'help-rules', id: 'help-rules', hidden: true, label: 'All the rules' },
    ...RULES.map((rule) => h('li', {}, icon(rule.icon), h('span', { text: rule.text })))
  );
  const rulesText = h('span', { text: 'Rules' });
  const toggle = h('button', { class: 'btn help-rules-toggle', attrs: { 'aria-expanded': 'false', 'aria-controls': 'help-rules' } }, icon('info'), rulesText);
  toggle.addEventListener('click', () => {
    const open = rules.hidden;
    rules.hidden = !open;
    steps.hidden = open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.replaceChildren(icon(open ? 'back' : 'info'), rulesText);
    rulesText.textContent = open ? 'Steps' : 'Rules';
  });
  const el = h(
    'section',
    { class: pageClass('help'), attrs: { 'aria-labelledby': 'help-title' } },
    h('h1', { id: 'help-title', class: 'sign', text: 'How to play' }),
    h('p', { class: 'help-lede' }, icon('clock'), h('span', { text: 'Bank the most logs in 60 seconds' })),
    steps,
    rules,
    h('div', { class: 'help-actions' }, done, toggle)
  );
  return { el, focus: done };
};
