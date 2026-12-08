/**
 * Device classes and the play-screen layout (D-036). Pure functions of the
 * environment so they can be tested without a browser.
 *
 * Classes, by capability first and then size:
 *  - phone: coarse primary pointer, shorter side under 600 CSS px;
 *  - tablet: coarse primary pointer, shorter side 600 or more;
 *  - desktop: fine primary pointer (hybrid touch laptops included; the
 *    keyboard controls remain available in expanded/full-screen views).
 */

export type DeviceClass = 'phone' | 'tablet' | 'desktop';
/** Desktop keyboard, or a touch joystick / optional direction pad. */
export type ControlScheme = 'keyboard' | 'joystick' | 'pad';
export type ControlsSetting = 'auto' | 'joystick' | 'pad';

export const TABLET_MIN_SIDE = 600;

export const deviceClass = (env: { coarse: boolean; width: number; height: number }): DeviceClass => {
  if (!env.coarse) return 'desktop';
  return Math.min(env.width, env.height) < TABLET_MIN_SIDE ? 'phone' : 'tablet';
};

/**
 * Desktop always uses keyboard. Touch: a URL override (`?controls=touch|pad`, or the older
 * `?touch=1|0`) for testing, then the player's setting, then automatic
 * (touch devices get the joystick).
 */
export const controlScheme = (device: DeviceClass, setting: ControlsSetting, override: string | null): ControlScheme => {
  if (device === 'desktop') return 'keyboard';
  if (override === 'touch' || override === 'joystick' || override === '1') return 'joystick';
  if (override === 'pad' || override === 'buttons' || override === '0') return 'pad';
  if (setting !== 'auto') return setting;
  return 'joystick';
};

export type PlayLayout = {
  /** Desktop square map below the HUD; touch map under all overlays. */
  arrange: 'side' | 'overlay';
  /** The square field edge in CSS px (the shorter side of a zoomed field). */
  field: number;
  /** The field box in CSS px: square, or longer along the free axis when zoomed. */
  fieldWidth: number;
  fieldHeight: number;
  /** Rectangular touch maps and small square maps follow the beaver (D-039, D-047). */
  zoomed: boolean;
  hud: number;
  /** Reserved control space: zero; touch controls overlay the map. */
  controls: number;
};

/** Below this the field stays put and a tiny window clips instead (nothing real is that small). */
const MIN_FIELD = 120;
/** The smallest square field that shows the whole 24-tile world at 25 CSS px a tile (camera.ts `fullViewMinField`). */
export const FULL_VIEW_FIELD = 24 * 25;
/**
 * Touch devices use the entire viewport for the map, with HUD and controls
 * overlaid (D-047). Desktop keeps the largest square map below its HUD,
 * without reserving any space for on-screen movement or Build controls.
 */
export const playLayout = (env: { width: number; height: number; device: DeviceClass; scheme: ControlScheme }): PlayLayout => {
  const { width, height, device } = env;
  const hud = device === 'phone' ? (height < 480 ? 50 : 56) : 64;
  if (device !== 'desktop') {
    const fieldWidth = Math.max(MIN_FIELD, Math.floor(width));
    const fieldHeight = Math.max(MIN_FIELD, Math.floor(height));
    const field = Math.min(fieldWidth, fieldHeight);
    return { arrange: 'overlay', field, fieldWidth, fieldHeight, zoomed: fieldWidth !== fieldHeight || field < FULL_VIEW_FIELD, hud, controls: 0 };
  }
  const field = Math.max(MIN_FIELD, Math.floor(Math.min(width, height - hud)));
  return { arrange: 'side', field, fieldWidth: field, fieldHeight: field, zoomed: field < FULL_VIEW_FIELD, hud, controls: 0 };
};

/** The live environment (guarded for non-browser callers). */
export const touchCapability = (coarse: boolean, fine: boolean, hovering: boolean, touches: number): boolean =>
  coarse || (!fine && !hovering && touches > 0);

export const currentEnv = (): { coarse: boolean; width: number; height: number } => {
  try {
    // An embedded touch surface may expose no primary pointer. Keep fine,
    // hover-capable hybrid laptops on the keyboard/desktop path.
    const coarse = touchCapability(matchMedia('(pointer: coarse)').matches, matchMedia('(pointer: fine)').matches,
      matchMedia('(hover: hover)').matches, navigator.maxTouchPoints ?? 0);
    return { coarse, width: innerWidth, height: innerHeight };
  } catch {
    return { coarse: false, width: 1280, height: 800 };
  }
};

export const controlsOverride = (): string | null => {
  try {
    const params = new URLSearchParams(location.search);
    return params.get('controls') ?? params.get('touch');
  } catch {
    return null;
  }
};
