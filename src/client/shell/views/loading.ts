import { h, icon } from '../dom.ts';
import { pageClass, type View } from './view.ts';

/**
 * The loading card. game.html paints it (over the valley) before any
 * script runs; the shell adopts those very nodes for the first load, so the
 * beaver keeps walking without a restart, and moves its real steps on:
 * joining the river (bootstrap), getting the game ready (the game and
 * Phaser chunk) and painting the valley (the texture pre-paint). Starting,
 * a retried load and the load error reuse a copy of the same card.
 */

export type LoadStep = 'join' | 'game' | 'paint' | 'start';
export type LoadState = 'active' | 'done';

export const STEP_LABELS: Readonly<Record<LoadStep, string>> = {
  join: 'Joining the river',
  game: 'Getting the game ready',
  paint: 'Painting the valley',
  start: 'Getting your ranked start',
};

/** How much of the bar each step fills. */
const WEIGHT: Readonly<Record<LoadStep, number>> = { join: 3, game: 4, paint: 2, start: 3 };

/** Short, true to the rules (GAMEPLAY, BACKEND "Leaderboard and ties"); the first is in game.html. */
export const TIPS: readonly string[] = [
  'Bridges cost logs but save trips.',
  'Logs on your back at the bell don’t count.',
  'Ties share a rank.',
  'Walk into the lodge yard to bank every log at once.',
  'A full log train leaves logs on the ground.',
  'Each banked log is one point.',
  'Only your best ranked run of the day counts.',
  'Practice runs are never ranked.',
];

const TIP_MS = 4500;

export type LoadingView = View & {
  /** Marks a step running or finished and moves the bar. */
  step(step: LoadStep, state: LoadState): void;
  /** True once every step is done. */
  readonly complete: boolean;
};

/** The first-paint card, copied before the shell changes it (for Starting, retries and the error card). */
let template: HTMLElement | null = null;

/** Finds game.html's first-paint scene in `root` and keeps a pristine copy of its card. */
export const findBootScene = (root: HTMLElement): HTMLElement | null => {
  const scene = root.querySelector<HTMLElement>(':scope > .boot');
  const card = scene?.querySelector<HTMLElement>('.boot-card');
  if (card) template ??= card.cloneNode(true) as HTMLElement;
  return scene ?? null;
};

/** The resting beaver and its logs (no animation), for the load error card. */
export const restingHauler = (): HTMLElement | null => {
  const hauler = template?.querySelector<HTMLElement>('.hauler')?.cloneNode(true) as HTMLElement | undefined;
  if (!hauler) return null;
  hauler.classList.add('is-still');
  return hauler;
};

/** A card like game.html's, for when the page has no boot scene to copy (the beaver mark stands in). */
const buildCard = (): HTMLElement =>
  h(
    'section',
    { class: 'boot-card' },
    h('div', { class: 'loading-mark' }, icon('beaver')),
    h('h1', { class: 'boot-title', text: 'Loading the river…' }),
    h('div', { class: 'boot-bar', role: 'progressbar', attrs: { 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '6' } }, h('i')),
    h('ol', { class: 'boot-steps' }),
    h('p', { class: 'boot-tip' }, h('b', { text: 'Tip' }), ' ', h('span', { text: TIPS[0]! })),
    h('p', { class: 'boot-slow' }, h('b', { text: 'Still loading… slow connection?' }), ' ', h('span', { text: 'Hang tight, or check your connection.' })),
    h('p', { class: 'sr-only', role: 'status' })
  );

type Options = {
  /** The title line (Starting says what it is starting). */
  title?: string;
  steps: readonly LoadStep[];
  /** game.html's scene, driven in place instead of a copy. */
  scene?: HTMLElement | null;
};

export const loadingView = (options: Options): LoadingView => {
  const adopted = options.scene?.querySelector<HTMLElement>('.boot-card') ?? null;
  const card = adopted ?? ((template?.cloneNode(true) as HTMLElement | undefined) ?? buildCard());
  const el = adopted ? options.scene! : h('section', { class: pageClass('loading'), attrs: { 'aria-busy': 'true' } }, card);
  const title = card.querySelector<HTMLElement>('.boot-title');
  const bar = card.querySelector<HTMLElement>('.boot-bar');
  const live = card.querySelector<HTMLElement>('[role="status"]');
  const tip = card.querySelector<HTMLElement>('.boot-tip span');
  if (title && options.title) title.textContent = options.title;
  if (title && !title.id) title.id = 'boot-title';
  bar?.setAttribute('aria-labelledby', title?.id ?? 'boot-title');

  // The step list: game.html's items when they match, otherwise fresh ones.
  const list = card.querySelector<HTMLOListElement>('.boot-steps') ?? h('ol', { class: 'boot-steps' });
  const items = new Map<LoadStep, HTMLLIElement>();
  const existing = [...list.querySelectorAll<HTMLLIElement>('li[data-step]')];
  if (existing.map((li) => li.dataset.step).join() === options.steps.join()) {
    for (const li of existing) items.set(li.dataset.step as LoadStep, li);
  } else {
    list.replaceChildren(...options.steps.map((step) => h('li', { data: { step }, text: STEP_LABELS[step] })));
    for (const li of list.querySelectorAll<HTMLLIElement>('li')) items.set(li.dataset.step as LoadStep, li);
  }
  const states = new Map<LoadStep, LoadState>();
  for (const [step, li] of items) {
    const state = li.dataset.state;
    if (state === 'active' || state === 'done') states.set(step, state);
  }

  const update = (): void => {
    let total = 0;
    let filled = 0;
    let running: LoadStep | null = null;
    for (const step of options.steps) {
      total += WEIGHT[step];
      const state = states.get(step);
      if (state === 'done') filled += WEIGHT[step];
      else if (state === 'active') {
        // A running step shows half its share, so the bar never sits still at zero.
        filled += WEIGHT[step] / 2;
        running ??= step;
      }
    }
    const value = total > 0 ? Math.max(0.06, filled / total) : 1;
    card.style.setProperty('--progress', value.toFixed(3));
    const label = running ? STEP_LABELS[running] : 'Ready';
    bar?.setAttribute('aria-valuenow', String(Math.round(value * 100)));
    bar?.setAttribute('aria-valuetext', label);
    if (live) live.textContent = running ? `${label}…` : 'Ready';
    card.dataset.progress = complete() ? 'done' : 'loading';
  };
  const complete = (): boolean => options.steps.every((step) => states.get(step) === 'done');

  // Tips change every few seconds, cross-fading their text.
  let tipIndex = Math.max(0, TIPS.indexOf(tip?.textContent ?? ''));
  const timers: number[] = [];
  const rotate = window.setInterval(() => {
    if (!tip) return;
    tip.classList.add('is-fading');
    timers.push(
      window.setTimeout(() => {
        tipIndex = (tipIndex + 1) % TIPS.length;
        tip.textContent = TIPS[tipIndex]!;
        tip.classList.remove('is-fading');
      }, 350)
    );
  }, TIP_MS);

  update();
  return {
    el,
    step(step, state) {
      if (!items.has(step) || states.get(step) === 'done') return;
      states.set(step, state);
      items.get(step)!.dataset.state = state;
      update();
    },
    get complete() {
      return complete();
    },
    destroy() {
      window.clearInterval(rotate);
      for (const timer of timers) window.clearTimeout(timer);
      if (adopted) el.remove();
    },
  };
};
