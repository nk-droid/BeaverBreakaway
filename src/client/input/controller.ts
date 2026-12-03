import { KeyboardState, bindKeyboard } from './keyboard.ts';
import { IDLE } from './quantize.ts';
import { JoystickState, bindBuildButton, bindJoystick } from './touch.ts';

/**
 * Merges keyboard and touch into the engine's input shape. The game calls
 * `sample()` once per input sample (10 Hz); the result has exactly the
 * InputFrame fields except the sample number, which the game assigns.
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
  | { kind: 'building' };

/** Button copy for a hint: always text, never colour alone. */
export const buildHintLabel = (hint: BuildHint): { label: string; detail: string } => {
  switch (hint.kind) {
    case 'ready':
      return { label: 'Build', detail: `Bridge · ${hint.cost} ${hint.cost === 1 ? 'log' : 'logs'}` };
    case 'short':
      return { label: 'Build', detail: `Need ${hint.need} more ${hint.need === 1 ? 'log' : 'logs'}` };
    case 'building':
      return { label: 'Building', detail: 'Hold tight' };
    case 'none':
      return { label: 'Build', detail: 'Find a bridge marker' };
  }
};

export type InputSurface = {
  window?: Window;
  stickZone?: HTMLElement | null;
  buildButton?: HTMLElement | null;
};

export class InputController {
  readonly keyboard = new KeyboardState();
  readonly joystick = new JoystickState();
  private buttonLatched = false;
  private enabled = false;
  private hint: BuildHint = { kind: 'none' };
  private bindings: { destroy(): void }[] = [];
  private readonly hintListeners = new Set<(hint: BuildHint) => void>();

  /** Wires DOM sources. Safe to call once per play layout; `destroy` undoes it. */
  attach(surface: InputSurface): void {
    const isActive = (): boolean => this.enabled;
    this.bindings.push(bindKeyboard(this.keyboard, { ...(surface.window ? { target: surface.window } : {}), isActive }));
    if (surface.stickZone) this.bindings.push(bindJoystick(surface.stickZone, this.joystick, { isActive }));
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
    this.buttonLatched = false;
  }

  /** Touch wins while the stick is deflected; otherwise the keyboard decides. */
  sample(): ControlSample {
    const keyboardBuild = this.keyboard.takeBuild();
    const buttonBuild = this.buttonLatched;
    this.buttonLatched = false;
    if (!this.enabled) return { direction: IDLE, build: false };
    const stick = this.joystick.direction();
    const direction = stick !== IDLE ? stick : this.keyboard.direction();
    return { direction, build: keyboardBuild || buttonBuild };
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
  }
}
