import { h, icon, type Child } from './dom.ts';
import type { IconName } from './icons.ts';

/**
 * Small game pieces for the shell: icon-and-number chips, rank medals,
 * keycaps and a seat row. Each one shows a glance-sized value and keeps a
 * full sentence for screen readers (visually hidden text, which also
 * becomes the hover tooltip), so meaning never rests on an icon or a
 * colour alone.
 */

export type ChipTone = 'plain' | 'gold' | 'moss' | 'river' | 'danger' | 'wood';

/** An icon with a short value ("12", "3h 20m", "Final"); `said` is the sentence a screen reader hears instead. */
export const chip = (name: IconName, value: string, said: string, tone: ChipTone = 'plain', extra = ''): HTMLSpanElement =>
  h(
    'span',
    { class: `chip ${extra}`.trim(), data: { tone }, attrs: { title: said } },
    icon(name),
    h('b', { class: 'chip-value', text: value, attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'sr-only', text: said })
  );

/** A row of chips that wraps; empty slots are skipped. */
export const chipRow = (className: string, ...chips: Child[]): HTMLDivElement => h('div', { class: `chip-row ${className}`.trim() }, ...chips);

/** A place or rank as a medal: gold, silver and bronze for the podium, plain wood after that. The number is always written. */
export const medal = (place: number, said = `Rank ${place}`): HTMLSpanElement => {
  const tier = place === 1 ? 'gold' : place === 2 ? 'silver' : place === 3 ? 'bronze' : 'plain';
  return h(
    'span',
    { class: 'medal', data: { tier } },
    h('span', { class: 'medal-ribbon', attrs: { 'aria-hidden': 'true' } }),
    h('b', { class: 'medal-num', text: String(place), attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'sr-only', text: said })
  );
};

/** "1st", "2nd", "3rd", "11th". */
export const ordinal = (n: number): string => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

/** A keyboard key drawn as a keycap. */
export const keycap = (text: string, wide = false): HTMLElement => h('kbd', { class: `keycap${wide ? ' is-wide' : ''}`, text });

/** A one-line tip: an icon and a few words; the full rule stays for screen readers and as the tooltip. */
export const tip = (name: IconName, short: string, said: string): HTMLLIElement =>
  h('li', { class: 'tip', attrs: { title: said } }, icon(name), h('b', { text: short, attrs: { 'aria-hidden': 'true' } }), h('span', { class: 'sr-only', text: said }));
