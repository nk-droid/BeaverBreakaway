import { IDLE, quantizeDirection } from './quantize.ts';

/**
 * The on-screen movement pad (desktop by default, any device by setting):
 * 3 x 3 buttons, eight directions and a centre that stops. Press and hold
 * with a mouse, pen or finger; sliding onto another button while pressed
 * changes direction; releasing stops. Cell vectors go through the same
 * quantizer as keys and the stick, so they give exactly the Compass indexes.
 */

/** Row-major cells: NW N NE / W stop E / SW S SE. */
export const PAD_CELLS: readonly (readonly [number, number])[] = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [0, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];
export const PAD_LABELS = ['north-west', 'north', 'north-east', 'west', 'stop', 'east', 'south-west', 'south', 'south-east'] as const;
export const PAD_CENTRE = 4;

export const padCellDirection = (cell: number): number => {
  const vector = PAD_CELLS[cell];
  return vector ? quantizeDirection(vector[0], vector[1]) : IDLE;
};

/** The direction a cell shows as active, or -1 when the direction is not a pad cell. */
export const padCellFor = (direction: number): number =>
  direction === IDLE ? -1 : PAD_CELLS.findIndex((_, cell) => cell !== PAD_CENTRE && padCellDirection(cell) === direction);

/** Which cell a point falls in; points outside are clamped to the nearest edge cell (a drag past the pad keeps going). */
export const cellAt = (x: number, y: number, rect: { left: number; top: number; width: number; height: number }): number => {
  const col = Math.min(2, Math.max(0, Math.floor(((x - rect.left) / Math.max(1, rect.width)) * 3)));
  const row = Math.min(2, Math.max(0, Math.floor(((y - rect.top) / Math.max(1, rect.height)) * 3)));
  return row * 3 + col;
};

export class PadState {
  private pointer: number | null = null;
  private cell: number | null = null;

  get active(): boolean {
    return this.pointer !== null;
  }

  get activeCell(): number | null {
    return this.cell;
  }

  press(pointerId: number, cell: number): boolean {
    if (this.pointer !== null) return false;
    this.pointer = pointerId;
    this.cell = cell;
    return true;
  }

  move(pointerId: number, cell: number): boolean {
    if (pointerId !== this.pointer || cell === this.cell) return false;
    this.cell = cell;
    return true;
  }

  release(pointerId: number): boolean {
    if (pointerId !== this.pointer) return false;
    this.reset();
    return true;
  }

  reset(): void {
    this.pointer = null;
    this.cell = null;
  }

  direction(): number {
    return this.cell === null ? IDLE : padCellDirection(this.cell);
  }
}

export type PadBinding = { destroy(): void };

/** Binds a 3 x 3 pad element with pointer capture on the pad itself. */
export const bindPad = (pad: HTMLElement, state: PadState, options: { isActive: () => boolean; onChange?: () => void }): PadBinding => {
  const at = (event: PointerEvent): number => cellAt(event.clientX, event.clientY, pad.getBoundingClientRect());
  const down = (event: PointerEvent): void => {
    if (!options.isActive()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!state.press(event.pointerId, at(event))) return;
    event.preventDefault();
    try {
      pad.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointers may not capture; the pad still tracks inside its bounds.
    }
    options.onChange?.();
  };
  const move = (event: PointerEvent): void => {
    if (state.move(event.pointerId, at(event))) {
      event.preventDefault();
      options.onChange?.();
    }
  };
  const up = (event: PointerEvent): void => {
    if (state.release(event.pointerId)) options.onChange?.();
  };
  pad.addEventListener('pointerdown', down);
  pad.addEventListener('pointermove', move);
  pad.addEventListener('pointerup', up);
  pad.addEventListener('pointercancel', up);
  pad.addEventListener('lostpointercapture', up);
  return {
    destroy: () => {
      pad.removeEventListener('pointerdown', down);
      pad.removeEventListener('pointermove', move);
      pad.removeEventListener('pointerup', up);
      pad.removeEventListener('pointercancel', up);
      pad.removeEventListener('lostpointercapture', up);
      state.reset();
    },
  };
};
