import { KeyboardState, bindKeyboard } from './keyboard.ts';
import { PadState, bindPad } from './pad.ts';
import { IDLE } from './quantize.ts';
import { JoystickState, bindBuildButton, bindJoystick } from './touch.ts';

/**
 * Merges the keyboard, the touch stick and the on-screen pad into the
 * engine's input shape. The game calls `sample()` once per input sample;
 * the result has exactly the InputFrame fields except the sample number,
 * which the game assigns.
 * `build` is a one-shot latch: a press is reported by exactly one sample.
 */
export type ControlSample = { direction: number; build: boolean };

/** What the build button should offer right now; set by the game (A21). */
export type BuildHint =
  /** No bridge anchor in reach. */
  | { kind: 'none' }
  /** Next to a closed bridge with enough logs. */
  | { kind: 'ready'; cost: number }
  /** Next to a closed bridge without enough logs. */
  | { kind: 'short'; cost: number; need: number }
  /** Construction in progress; movement is locked. */
  | { kind: 'building' }
  /** Live only (D-040): another beaver is building the bridge in reach. */
  | { kind: 'taken' };

/**
 * Button copy for a hint: always text, never colour alone. `detail` is the
 * glance-sized line under the label (a cost beside a log icon, "Need 2",
 * "Taken"); `said` is the sentence for the button's accessible name.
 */
export const buildHintLabel = (hint: BuildHint): { label: string; detail: string; said: string; icon: 'log' | 'hammer' | 'users' | null } => {
  const logs = (n: number): string => `${n} ${n === 1 ? 'log' : 'logs'}`;
  switch (hint.kind) {
    case 'ready':
      return { label: 'Build', detail: String(hint.cost), said: `Bridge · ${logs(hint.cost)}`, icon: 'log' };
    case 'short':
      return { label: 'Build', detail: `Need ${hint.need}`, said: `Need ${hint.need} more ${hint.need === 1 ? 'log' : 'logs'}`, icon: 'log' };
    case 'building':
      return { label: 'Building', detail: '', said: 'Hold tight', icon: 'hammer' };
    case 'taken':
      return { label: 'Build', detail: 'Taken', said: 'Someone else is building this', icon: 'users' };
    case 'none':
      return { label: 'Build', detail: 'Find a marker', said: 'Find a bridge marker', icon: null };
  }
};

export type InputSurface = {
  window?: Window;
  stickZone?: HTMLElement | null;
  /** The on-screen 3 x 3 movement pad. */
  pad?: HTMLElement | null;
  buildButton?: HTMLElement | null;
};

export class InputController {
  readonly keyboard = new KeyboardState();
  readonly joystick = new JoystickState();
  readonly pad = new PadState();
  private buttonLatched = false;
  private readonly changeListeners = new Set<() => void>();
  private enabled = false;
  private hint: BuildHint = { kind: 'none' };
  private bindings: { destroy(): void; reset?(): void }[] = [];
  private readonly hintListeners = new Set<(hint: BuildHint) => void>();

  /** Wires DOM sources. Safe to call once per play layout; `destroy` undoes it. */
  attach(surface: InputSurface): void {
    const isActive = (): boolean => this.enabled;
    const onChange = (): void => this.changed();
    this.bindings.push(bindKeyboard(this.keyboard, { ...(surface.window ? { target: surface.window } : {}), isActive, onChange }));
    if (surface.stickZone) this.bindings.push(bindJoystick(surface.stickZone, this.joystick, { isActive, onChange, onBuild: () => this.pressBuild() }));
    if (surface.pad) this.bindings.push(bindPad(surface.pad, this.pad, { isActive, onChange }));
    if (surface.buildButton) {
      this.bindings.push(bindBuildButton(surface.buildButton, { isActive, press: () => this.pressBuild() }));
    }
    // Losing focus or hiding the page releases everything: no stuck keys or stick.
    const target = surface.window ?? window;
    const release = (): void => this.reset();
    const onVisibility = (): void => {
      if (target.document.hidden) this.reset();
    };
    target.addEventListener('blur', release);
    target.document.addEventListener('visibilitychange', onVisibility);
    this.bindings.push({
      destroy: () => {
        target.removeEventListener('blur', release);
        target.document.removeEventListener('visibilitychange', onVisibility);
      },
    });
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Input only counts while a round is live; disabling drops held state. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.reset();
  }

  /** The touch build button (or any other UI) requests a build. */
  pressBuild(): void {
    if (this.enabled) this.buttonLatched = true;
  }

  /** Releases every held key and the stick (hidden page, focus loss). */
  reset(): void {
    this.keyboard.clear();
    this.joystick.reset();
    this.pad.reset();
    this.buttonLatched = false;
    for (const binding of this.bindings) binding.reset?.();
    this.changed();
  }

  /** The direction a sample would read now, without consuming a build press. */
  currentDirection(): number {
    const stick = this.joystick.direction();
    if (stick !== IDLE) return stick;
    const pad = this.pad.direction();
    if (this.pad.active) return pad;
    return this.keyboard.direction();
  }

  /** Called whenever held keys, the pad or the stick change (to mirror them on screen). */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  /** The stick wins while deflected, then a held pad button, then the keys. */
  sample(): ControlSample {
    const keyboardBuild = this.keyboard.takeBuild();
    const buttonBuild = this.buttonLatched;
    this.buttonLatched = false;
    if (!this.enabled) return { direction: IDLE, build: false };
    return { direction: this.currentDirection(), build: keyboardBuild || buttonBuild };
  }

  get buildHint(): BuildHint {
    return this.hint;
  }

  setBuildHint(hint: BuildHint): void {
    this.hint = hint;
    for (const listener of this.hintListeners) listener(hint);
  }

  onBuildHint(listener: (hint: BuildHint) => void): () => void {
    this.hintListeners.add(listener);
    return () => this.hintListeners.delete(listener);
  }

  destroy(): void {
    for (const binding of this.bindings) binding.destroy();
    this.bindings = [];
    this.hintListeners.clear();
    this.setEnabled(false);
    this.changeListeners.clear();
  }
}
