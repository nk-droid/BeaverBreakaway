import { RULES, RULES_V1 } from '../../shared/contracts/rules.ts';

/**
 * The one place a control vector becomes a direction index. Keyboard and
 * touch both call `quantizeDirection`, so the same vector always yields the
 * same index on every device (GAMEPLAY "Simulation design", D-005).
 *
 * Index i is the angle 2*pi*i/256 clockwise from east on screen (y grows
 * downward): 0 east, 64 south, 128 west, 192 north. 256 means idle.
 */

const RULES_1 = RULES[RULES_V1];
export const DIRECTION_COUNT = RULES_1.directionCount;
export const IDLE = RULES_1.idleDirection;

/** Joystick deflections at or below this fraction of the stick radius are idle. */
export const JOYSTICK_DEAD_ZONE = 0.2;

/**
 * Vector -> angle -> nearest of 256 indexes. A vector whose length is at or
 * below `deadZone` (or that is zero or not finite) maps to IDLE.
 */
export const quantizeDirection = (dx: number, dy: number, deadZone = 0): number => {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return IDLE;
  const length = Math.hypot(dx, dy);
  if (length === 0 || length <= deadZone) return IDLE;
  const turns = Math.atan2(dy, dx) / (2 * Math.PI);
  const index = Math.round(turns * DIRECTION_COUNT);
  return ((index % DIRECTION_COUNT) + DIRECTION_COUNT) % DIRECTION_COUNT;
};

/** Held arrow/WASD keys as a vector; opposite keys cancel. */
export type HeldKeys = { up: boolean; down: boolean; left: boolean; right: boolean };

export const keyVector = (keys: HeldKeys): [number, number] => [
  (keys.right ? 1 : 0) - (keys.left ? 1 : 0),
  (keys.down ? 1 : 0) - (keys.up ? 1 : 0),
];

/** Keyboard path: the held keys' vector through the shared quantizer. */
export const keyboardDirection = (keys: HeldKeys): number => {
  const [dx, dy] = keyVector(keys);
  return quantizeDirection(dx, dy, 0);
};

/**
 * Touch path: a stick offset in pixels from its origin, normalised by the
 * stick radius, through the same quantizer with the joystick dead zone.
 */
export const joystickDirection = (offsetX: number, offsetY: number, radius: number): number =>
  radius > 0 ? quantizeDirection(offsetX / radius, offsetY / radius, JOYSTICK_DEAD_ZONE) : IDLE;
