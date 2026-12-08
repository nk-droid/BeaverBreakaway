import { IDLE, joystickDirection } from './quantize.ts';
import { StickBuildGesture } from './stick-build.ts';

/**
 * Touch controls: a floating virtual joystick on the left (its base appears
 * where the thumb lands inside the stick zone) and a large contextual build
 * button on the right. `JoystickState` is plain data for tests; the DOM
 * binding uses pointer capture so the stick keeps tracking outside its zone.
 */

export const STICK_RADIUS = 52;

export class JoystickState {
  radius: number;
  private pointer: number | null = null;
  private originX = 0;
  private originY = 0;
  private offsetX = 0;
  private offsetY = 0;

  constructor(radius = STICK_RADIUS) {
    this.radius = radius;
  }

  get active(): boolean {
    return this.pointer !== null;
  }

  get pointerId(): number | null {
    return this.pointer;
  }

  /** Starts tracking a pointer; a second finger is ignored while one is held. */
  begin(pointerId: number, x: number, y: number): boolean {
    if (this.pointer !== null) return false;
    this.pointer = pointerId;
    this.originX = x;
    this.originY = y;
    this.offsetX = 0;
    this.offsetY = 0;
    return true;
  }

  move(pointerId: number, x: number, y: number): boolean {
    if (pointerId !== this.pointer) return false;
    this.offsetX = x - this.originX;
    this.offsetY = y - this.originY;
    return true;
  }

  end(pointerId: number): boolean {
    if (pointerId !== this.pointer) return false;
    this.reset();
    return true;
  }

  reset(): void {
    this.pointer = null;
    this.offsetX = 0;
    this.offsetY = 0;
  }

  origin(): { x: number; y: number } {
    return { x: this.originX, y: this.originY };
  }

  /** The knob position relative to the base, clamped to the radius. */
  knob(): { x: number; y: number } {
    const length = Math.hypot(this.offsetX, this.offsetY);
    if (length <= this.radius || length === 0) return { x: this.offsetX, y: this.offsetY };
    const k = this.radius / length;
    return { x: this.offsetX * k, y: this.offsetY * k };
  }

  direction(): number {
    return this.pointer === null ? IDLE : joystickDirection(this.offsetX, this.offsetY, this.radius);
  }
}

export type TouchBinding = { destroy(): void; reset?(): void };

/**
 * Binds the stick zone. The base and knob are children the binding
 * positions with CSS custom properties; `data-active` shows them.
 */
export const bindJoystick = (
  zone: HTMLElement,
  state: JoystickState,
  options: { isActive: () => boolean; onChange?: () => void; onBuild?: () => void }
): TouchBinding => {
  const base = zone.querySelector<HTMLElement>('[data-stick-base]');
  const gesture = new StickBuildGesture();
  let pending = 0;
  const render = (): void => {
    pending = 0;
    const knob = state.knob();
    if (base) {
      base.style.setProperty('--kx', `${knob.x}px`);
      base.style.setProperty('--ky', `${knob.y}px`);
    }
  };
  const changed = (): void => {
    const active = String(state.active);
    if (zone.dataset.active !== active) zone.dataset.active = active;
    if (!pending) pending = requestAnimationFrame(render);
    options.onChange?.();
  };
  const down = (event: PointerEvent): void => {
    if (!options.isActive()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // The stick scales with the screen, so its throw follows the drawn base.
    if (base && base.offsetWidth > 0) state.radius = base.offsetWidth / 2;
    if (!state.begin(event.pointerId, event.clientX, event.clientY)) { gesture.reset(); return; }
    const rect = zone.getBoundingClientRect();
    base?.style.setProperty('--x', `${event.clientX - rect.left}px`);
    base?.style.setProperty('--y', `${event.clientY - rect.top}px`);
    gesture.down(event.pointerId, event.clientX, event.clientY, event.timeStamp);
    event.preventDefault();
    try {
      zone.setPointerCapture(event.pointerId);
    } catch {
      // Capture can fail for synthetic pointers; tracking still works inside the zone.
    }
    changed();
  };
  const move = (event: PointerEvent): void => {
    if (state.move(event.pointerId, event.clientX, event.clientY)) {
      gesture.move(event.pointerId, event.clientX, event.clientY);
      event.preventDefault();
      changed();
    }
  };
  const up = (event: PointerEvent): void => {
    if (state.end(event.pointerId)) {
      if (options.isActive() && gesture.up(event.pointerId, event.clientX, event.clientY, event.timeStamp)) options.onBuild?.();
      changed();
    }
  };
  const cancel = (event: PointerEvent): void => {
    if (state.end(event.pointerId)) { gesture.reset(); changed(); }
  };
  const click = (event: MouseEvent): void => {
    // Assistive technology/keyboard activation is already a deliberate action.
    if (event.detail === 0 && options.isActive()) { gesture.reset(); options.onBuild?.(); }
  };
  const key = (event: KeyboardEvent): void => {
    if (!options.isActive() || event.altKey || event.ctrlKey || event.metaKey || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) { gesture.reset(); options.onBuild?.(); }
  };
  zone.addEventListener('pointerdown', down);
  zone.addEventListener('pointermove', move);
  zone.addEventListener('pointerup', up);
  zone.addEventListener('pointercancel', cancel);
  zone.addEventListener('lostpointercapture', cancel);
  zone.addEventListener('click', click);
  zone.addEventListener('keydown', key);
  return {
    reset: () => { state.reset(); gesture.reset(); changed(); },
    destroy: () => {
      zone.removeEventListener('pointerdown', down);
      zone.removeEventListener('pointermove', move);
      zone.removeEventListener('pointerup', up);
      zone.removeEventListener('pointercancel', cancel);
      zone.removeEventListener('lostpointercapture', cancel);
      zone.removeEventListener('click', click);
      zone.removeEventListener('keydown', key);
      cancelAnimationFrame(pending);
      gesture.reset();
      state.reset();
    },
  };
};

/**
 * Binds the build button: a pointer press latches immediately (no click
 * delay); keyboard activation of the focused button (click with detail 0)
 * latches too. A pointer click after its own pointerdown does not latch twice.
 */
export const bindBuildButton = (
  button: HTMLElement,
  options: { isActive: () => boolean; press: () => void }
): TouchBinding => {
  const down = (event: PointerEvent): void => {
    if (!options.isActive()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    button.dataset.pressed = 'true';
    options.press();
  };
  const release = (): void => {
    delete button.dataset.pressed;
  };
  const click = (event: MouseEvent): void => {
    if (event.detail === 0 && options.isActive()) options.press();
  };
  button.addEventListener('pointerdown', down);
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('pointerleave', release);
  button.addEventListener('click', click);
  return {
    destroy: () => {
      button.removeEventListener('pointerdown', down);
      button.removeEventListener('pointerup', release);
      button.removeEventListener('pointercancel', release);
      button.removeEventListener('pointerleave', release);
      button.removeEventListener('click', click);
    },
  };
};
