import { keyboardDirection, type HeldKeys } from './quantize.ts';

/**
 * Desktop controls: WASD or arrow keys move in the eight Compass directions;
 * Space or E requests a build. The state is plain data so it can be tested
 * without a DOM; `bindKeyboard` wires it to window events.
 */

type Move = keyof HeldKeys;

const MOVE_KEYS: Readonly<Record<string, Move>> = {
  KeyW: 'up',
  ArrowUp: 'up',
  KeyS: 'down',
  ArrowDown: 'down',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
};

const BUILD_KEYS: ReadonlySet<string> = new Set(['Space', 'KeyE']);

/** Fallback for virtual keyboards that report `key` but an empty `code`. */
const KEY_TO_CODE: Readonly<Record<string, string>> = {
  w: 'KeyW',
  a: 'KeyA',
  s: 'KeyS',
  d: 'KeyD',
  e: 'KeyE',
  ' ': 'Space',
  Spacebar: 'Space',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
};

export const normalizeKey = (code: string, key: string): string =>
  code !== '' && code !== 'Unidentified' ? code : (KEY_TO_CODE[key.length === 1 ? key.toLowerCase() : key] ?? key);

export const isMoveKey = (code: string): boolean => code in MOVE_KEYS;
export const isBuildKey = (code: string): boolean => BUILD_KEYS.has(code);

export class KeyboardState {
  private readonly held = new Set<string>();
  private buildLatched = false;

  /** Returns true when the key is one of ours (the caller then prevents default). */
  keyDown(code: string, repeat = false): boolean {
    if (isMoveKey(code)) {
      this.held.add(code);
      return true;
    }
    if (isBuildKey(code)) {
      if (!repeat) this.buildLatched = true;
      return true;
    }
    return false;
  }

  keyUp(code: string): boolean {
    return this.held.delete(code) || isBuildKey(code);
  }

  /** Releases everything (focus loss, hidden page, screen change). */
  clear(): void {
    this.held.clear();
    this.buildLatched = false;
  }

  heldKeys(): HeldKeys {
    const keys: HeldKeys = { up: false, down: false, left: false, right: false };
    for (const code of this.held) {
      const move = MOVE_KEYS[code];
      if (move) keys[move] = true;
    }
    return keys;
  }

  direction(): number {
    return keyboardDirection(this.heldKeys());
  }

  /** One-shot: true once per press, cleared on read. */
  takeBuild(): boolean {
    const latched = this.buildLatched;
    this.buildLatched = false;
    return latched;
  }
}

const TEXT_INPUT_TYPES = new Set([
  'text', 'search', 'email', 'number', 'password', 'tel', 'url', 'date', 'time', 'datetime-local', 'month', 'week',
]);
const MENU_ROLES = new Set(['menu', 'menubar', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'listbox', 'option', 'combobox', 'textbox', 'searchbox', 'dialog', 'alertdialog']);

/** Focus is somewhere keys belong to: a form field, an editable region or an open menu/dialog. */
export const isTypingTarget = (element: Element | null): boolean => {
  for (let el: Element | null = element; el !== null; el = el.parentElement) {
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (TEXT_INPUT_TYPES.has(type)) return true;
    }
    if ((el as Partial<HTMLElement>).isContentEditable === true) return true;
    if (tag === 'DIALOG' && el.hasAttribute('open')) return true;
    const role = el.getAttribute('role');
    if (role !== null && MENU_ROLES.has(role)) return true;
  }
  return false;
};

/** Buttons and links activate on Space/Enter themselves; let them. */
const isActivatable = (element: Element | null): boolean =>
  element !== null &&
  (element.tagName === 'BUTTON' ||
    element.tagName === 'SUMMARY' ||
    (element.tagName === 'A' && element.hasAttribute('href')) ||
    (element.tagName === 'INPUT' && /^(button|submit|reset|checkbox|radio)$/i.test(element.getAttribute('type') ?? '')) ||
    element.getAttribute('role') === 'button');

export type KeyboardBinding = { destroy(): void };

/**
 * Listens on `target` (normally window) while `isActive()` is true. Keys are
 * ignored while focus is in a form field or menu, and with modifier keys so
 * browser shortcuts keep working. Releasing keys is always honoured.
 */
export const bindKeyboard = (
  state: KeyboardState,
  options: { target?: Window; isActive: () => boolean; onChange?: () => void }
): KeyboardBinding => {
  const target = options.target ?? window;
  const onDown = (event: KeyboardEvent): void => {
    if (!options.isActive() || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const focused = target.document.activeElement;
    if (isTypingTarget(focused) || isTypingTarget(event.target instanceof Element ? event.target : null)) return;
    const code = normalizeKey(event.code, event.key);
    if (isBuildKey(code) && isActivatable(focused)) return;
    if (state.keyDown(code, event.repeat)) {
      event.preventDefault();
      if (!event.repeat) options.onChange?.();
    }
  };
  const onUp = (event: KeyboardEvent): void => {
    if (state.keyUp(normalizeKey(event.code, event.key))) {
      if (options.isActive()) event.preventDefault();
      options.onChange?.();
    }
  };
  const release = (): void => {
    state.clear();
    options.onChange?.();
  };
  const onVisibility = (): void => {
    if (target.document.hidden) state.clear();
  };
  target.addEventListener('keydown', onDown);
  target.addEventListener('keyup', onUp);
  target.addEventListener('blur', release);
  target.document.addEventListener('visibilitychange', onVisibility);
  return {
    destroy: () => {
      target.removeEventListener('keydown', onDown);
      target.removeEventListener('keyup', onUp);
      target.removeEventListener('blur', release);
      target.document.removeEventListener('visibilitychange', onVisibility);
      state.clear();
    },
  };
};
