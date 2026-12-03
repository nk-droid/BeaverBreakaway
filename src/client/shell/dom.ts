import { ICONS, type IconName } from './icons.ts';

/** Minimal DOM building; text always goes through textContent. */

type Props = {
  class?: string;
  text?: string;
  id?: string;
  role?: string;
  label?: string;
  hidden?: boolean;
  type?: 'button' | 'submit';
  attrs?: Record<string, string>;
  data?: Record<string, string>;
  onClick?: (event: MouseEvent) => void;
};

export type Child = Node | string | null | undefined | false;

export const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.id) el.id = props.id;
  if (props.role) el.setAttribute('role', props.role);
  if (props.label) el.setAttribute('aria-label', props.label);
  if (props.hidden) el.hidden = true;
  for (const [key, value] of Object.entries(props.attrs ?? {})) el.setAttribute(key, value);
  for (const [key, value] of Object.entries(props.data ?? {})) el.dataset[key] = value;
  if (el instanceof HTMLButtonElement) el.type = props.type ?? 'button';
  const { onClick } = props;
  if (onClick) el.addEventListener('click', (event) => onClick(event as MouseEvent));
  if (props.text !== undefined) el.textContent = props.text;
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) el.append(child);
  }
  return el;
};

/** An inline SVG icon; decorative unless `label` is given. */
export const icon = (name: IconName, label?: string): HTMLSpanElement => {
  const span = document.createElement('span');
  span.className = `icon icon-${name}`;
  span.innerHTML = ICONS[name];
  if (label) {
    span.setAttribute('role', 'img');
    span.setAttribute('aria-label', label);
  } else {
    span.setAttribute('aria-hidden', 'true');
  }
  return span;
};

/** A button with an icon and a visible text label (never an icon alone). */
export const iconButton = (
  name: IconName,
  text: string,
  onClick: (event: MouseEvent) => void,
  className = 'btn'
): HTMLButtonElement => h('button', { class: className, onClick }, icon(name), h('span', { class: 'btn-text', text }));

export const setText = (el: Element | null | undefined, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text;
};

/** replaceChildren that skips empty slots (null, undefined, false). */
export const fill = (el: Element, ...children: Child[]): void => {
  el.replaceChildren(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
};
