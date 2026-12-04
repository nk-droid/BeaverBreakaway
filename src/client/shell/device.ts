/**
 * Device classes and the play-screen layout (D-036). Pure functions of the
 * environment so they can be tested without a browser.
 *
 * Classes, by capability first and then size:
 *  - phone: coarse primary pointer, shorter side under 600 CSS px;
 *  - tablet: coarse primary pointer, shorter side 600 or more;
 *  - desktop: fine primary pointer (hybrid touch laptops included; the
 *    pad uses pointer events, so it also works by touch there).
 */

export type DeviceClass = 'phone' | 'tablet' | 'desktop';
/** joystick: floating touch stick; pad: on-screen 3x3 direction buttons. */
export type ControlScheme = 'joystick' | 'pad';
export type ControlsSetting = 'auto' | 'joystick' | 'pad';

export const TABLET_MIN_SIDE = 600;

export const deviceClass = (env: { coarse: boolean; width: number; height: number }): DeviceClass => {
  if (!env.coarse) return 'desktop';
  return Math.min(env.width, env.height) < TABLET_MIN_SIDE ? 'phone' : 'tablet';
};

/**
 * The control scheme: a URL override (`?controls=touch|pad`, or the older
 * `?touch=1|0`) for testing, then the player's setting, then automatic
 * (touch devices get the joystick, desktops the pad).
 */
export const controlScheme = (device: DeviceClass, setting: ControlsSetting, override: string | null): ControlScheme => {
  if (override === 'touch' || override === 'joystick' || override === '1') return 'joystick';
  if (override === 'pad' || override === 'buttons' || override === '0') return 'pad';
  if (setting !== 'auto') return setting;
  return device === 'desktop' ? 'pad' : 'joystick';
};

export type PlayLayout = {
  /** side: controls in columns beside the field; below: a control band under it. */
  arrange: 'side' | 'below';
  /** Square field edge in CSS px. */
  field: number;
  hud: number;
  /** Width of each side column (side) or height of the band (below). */
  controls: number;
};

/** Below this the field stays put and a tiny window clips instead (nothing real is that small). */
const MIN_FIELD = 120;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * The largest square field that leaves room for the controls. Both
 * arrangements are measured and the one with the bigger field wins, so a
 * wide window puts controls beside the field and a tall or narrow one puts
 * them below; no arrangement ever needs the page to scroll.
 */
export const playLayout = (env: { width: number; height: number; device: DeviceClass; scheme: ControlScheme }): PlayLayout => {
  const { width, height, device, scheme } = env;
  const hud = device === 'phone' ? (height < 480 ? 50 : 56) : 64;
  const gap = 12;
  // A side column must hold the pad (3 x 56 px + gaps), a comfortable stick or the Build button.
  const sideMin = scheme === 'pad' ? 200 : device === 'tablet' ? 170 : 140;
  const bandMin =
    scheme === 'pad' ? 220 : device === 'tablet' ? clamp(height * 0.22, 220, 300) : clamp(height * 0.24, 150, 220);
  const side = Math.floor(Math.min(height - hud - gap * 2, width - sideMin * 2));
  const below = Math.floor(Math.min(width - gap * 2, height - hud - bandMin - gap));
  if (side >= below) {
    const field = Math.max(MIN_FIELD, side);
    return { arrange: 'side', field, hud, controls: Math.max(0, Math.floor((width - field) / 2)) };
  }
  const field = Math.max(MIN_FIELD, below);
  return { arrange: 'below', field, hud, controls: Math.max(0, Math.floor(height - hud - field - gap)) };
};

/** The live environment (guarded for non-browser callers). */
export const currentEnv = (): { coarse: boolean; width: number; height: number } => {
  try {
    return { coarse: matchMedia('(pointer: coarse)').matches, width: innerWidth, height: innerHeight };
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
