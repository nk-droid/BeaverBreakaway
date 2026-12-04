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
  /** The square field edge in CSS px (the shorter side of a zoomed field). */
  field: number;
  /** The field box in CSS px: square, or longer along the free axis when zoomed. */
  fieldWidth: number;
  fieldHeight: number;
  /** The field is too small for the whole world at a readable size, so the camera follows the beaver (D-039). */
  zoomed: boolean;
  hud: number;
  /** Width of each side column (side) or height of the band (below). */
  controls: number;
};

/** Below this the field stays put and a tiny window clips instead (nothing real is that small). */
const MIN_FIELD = 120;
/** The smallest square field that shows the whole 24-tile world at 28 CSS px a tile (camera.ts `fullViewMinField`). */
export const FULL_VIEW_FIELD = 24 * 28;
/** A zoomed field grows along its free axis up to this aspect ratio. */
export const ZOOMED_MAX_ASPECT = 1.6;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * The largest square field that leaves room for the controls. Both
 * arrangements are measured and the one with the bigger field wins, so a
 * wide window puts controls beside the field and a tall or narrow one puts
 * them below; no arrangement ever needs the page to scroll.
 *
 * A field too small for the whole world (phones, small tablets in portrait)
 * shows a following camera instead (D-039), so its shape is free: it grows
 * along the free axis (taller in portrait, wider in landscape) up to
 * `ZOOMED_MAX_ASPECT`, leaving the controls a band or columns sized to hold
 * them, still where the thumbs rest.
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
  const arrange = side >= below ? 'side' : 'below';
  const field = Math.max(MIN_FIELD, arrange === 'side' ? side : below);
  let fieldWidth = field;
  let fieldHeight = field;
  const zoomed = field < FULL_VIEW_FIELD;
  if (zoomed) {
    // Room the controls really need once the field takes the rest: the tools
    // row and Build in the right column or band, the stick or pad in the left.
    if (arrange === 'side') {
      const column = scheme === 'pad' ? 200 : device === 'tablet' ? 210 : 200;
      fieldWidth = clamp(Math.floor(width - column * 2), field, Math.floor(field * ZOOMED_MAX_ASPECT));
    } else {
      const band = scheme === 'pad' ? 236 : device === 'tablet' ? clamp(height * 0.26, 240, 300) : clamp(height * 0.27, 204, 240);
      fieldHeight = clamp(Math.floor(height - hud - band - gap), field, Math.floor(field * ZOOMED_MAX_ASPECT));
    }
  }
  const controls = arrange === 'side' ? Math.floor((width - fieldWidth) / 2) : Math.floor(height - hud - fieldHeight - gap);
  return { arrange, field, fieldWidth, fieldHeight, zoomed, hud, controls: Math.max(0, controls) };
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
