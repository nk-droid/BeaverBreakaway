/**
 * The follow camera (D-039), as pure maths with no Phaser or DOM so it is
 * unit-tested in Node and reusable by any renderer (the solo scene, the
 * live client): it says how far to zoom and where to centre, and the
 * renderer applies that to its own camera.
 *
 * View choice. A field that shows the whole 24 x 24 world with tiles of at
 * least `FULL_VIEW_MIN_TILE_PX` CSS px keeps the full view (tablets,
 * desktops). A smaller field (phones, small portrait tablets) zooms to
 * about `FOLLOW_TILE_PX` per tile, never fewer than `MIN_TILES_ACROSS`
 * tiles across its short side and never past the world edge on its long
 * side, and follows a target.
 *
 * Follow. The centre eases toward the target plus a short look-ahead in its
 * direction of travel, clamped so the view never leaves the world. Easing
 * is exponential (frame-rate independent, never overshoots). Reduced motion
 * locks the centre to the target with no look-ahead and no intro.
 *
 * Intro. During the countdown the whole map shows, then the view eases in
 * to the target and is fully following `INTRO_DONE_MS` before tick 0, so it
 * never delays the round. All of this is presentation: nothing here reads or
 * changes input, timing or rules.
 */

export const FULL_VIEW_MIN_TILE_PX = 25;
export const FOLLOW_TILE_PX = 30;
export const MIN_TILES_ACROSS = 11;
/** Look-ahead: this much of the (smoothed) velocity, capped to a share of the view. */
export const LOOK_AHEAD_S = 0.55;
export const LOOK_AHEAD_MAX = 0.22;
/** Easing time constants (ms): the centre, and the velocity estimate. */
export const FOLLOW_TAU_MS = 135;
export const VELOCITY_TAU_MS = 110;
/** Intro: the whole map until `INTRO_EASE_FROM_MS` before tick 0, fully following `INTRO_DONE_MS` before it. */
export const INTRO_EASE_FROM_MS = 1_700;
export const INTRO_DONE_MS = 350;

export type ViewMode = 'full' | 'follow';
export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = { x: number; y: number; width: number; height: number };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The smallest square field (CSS px) that keeps the full-world view. */
export const fullViewMinField = (worldTiles = 24): number => worldTiles * FULL_VIEW_MIN_TILE_PX;

/** Mode and CSS px per tile for a field of `width` x `height` CSS px. */
export const chooseView = (width: number, height: number, worldTiles = 24): { mode: ViewMode; tilePx: number } => {
  const short = Math.max(1, Math.min(width, height));
  const long = Math.max(1, width, height);
  const full = short / worldTiles;
  // A rectangular touch viewport must cover the screen, rather than expose
  // blank space beyond the square world. Square desktop fields keep overview.
  if (full >= FULL_VIEW_MIN_TILE_PX && long - short < 1) return { mode: 'full', tilePx: full };
  const tilePx = Math.max(Math.min(FOLLOW_TILE_PX, short / MIN_TILES_ACROSS), long / worldTiles);
  return { mode: 'follow', tilePx };
};

/** Clamps a view centre so the view stays inside the world; an axis the view covers entirely is centred. */
export const clampCentre = (centre: Point, view: Size, world: Size): Point => {
  const axis = (c: number, v: number, w: number): number => (v >= w ? w / 2 : clamp(c, v / 2, w - v / 2));
  return { x: axis(centre.x, view.width, world.width), y: axis(centre.y, view.height, world.height) };
};

/** How far ahead of a target moving at `velocity` (world px per s) the camera looks. */
export const lookAhead = (velocity: Point, view: Size): Point => ({
  x: clamp(velocity.x * LOOK_AHEAD_S, -view.width * LOOK_AHEAD_MAX, view.width * LOOK_AHEAD_MAX),
  y: clamp(velocity.y * LOOK_AHEAD_S, -view.height * LOOK_AHEAD_MAX, view.height * LOOK_AHEAD_MAX),
});

/** Exponential approach from `from` toward `to` over `dtMs`: frame-rate independent and never past `to`. */
export const approach = (from: number, to: number, dtMs: number, tauMs: number): number => {
  if (tauMs <= 0) return to;
  if (!(dtMs > 0)) return from;
  return to + (from - to) * Math.exp(-dtMs / tauMs);
};

const smoothstep = (t: number): number => t * t * (3 - 2 * t);

/** Intro progress: 0 shows the whole map, 1 follows. Reduced motion skips straight to 1. */
export const introProgress = (nowMs: number, startAtMs: number, reduced: boolean): number => {
  if (reduced) return 1;
  const from = startAtMs - INTRO_EASE_FROM_MS;
  const span = INTRO_EASE_FROM_MS - INTRO_DONE_MS;
  return smoothstep(clamp((nowMs - from) / span, 0, 1));
};

/** The view rectangle of a centre and size. */
export const viewRect = (centre: Point, view: Size): Rect => ({
  x: centre.x - view.width / 2,
  y: centre.y - view.height / 2,
  width: view.width,
  height: view.height,
});

export const inRect = (p: Point, r: Rect, margin = 0): boolean =>
  p.x >= r.x + margin && p.x <= r.x + r.width - margin && p.y >= r.y + margin && p.y <= r.y + r.height - margin;

export type EdgePin = { x: number; y: number; angle: number };

/**
 * Where to pin a marker for an off-screen `target`: on the view's edge, inset
 * by `inset`, along the ray from the view centre, with the angle to the
 * target. Null while the target counts as on screen: inside the view shrunk
 * by `onScreen` (negative grows it, so a target just past the edge whose
 * sprite still shows counts). `avoid` (a corner overlay such as the
 * mini-map, in the same coordinates) pushes the pin along the edge out from
 * under it.
 */
export const edgePin = (view: Rect, target: Point, inset: number, avoid: Rect | null = null, onScreen = inset / 2): EdgePin | null => {
  if (inRect(target, view, onScreen)) return null;
  const cx = view.x + view.width / 2;
  const cy = view.y + view.height / 2;
  const dx = target.x - cx;
  const dy = target.y - cy;
  const hw = Math.max(1, view.width / 2 - inset);
  const hh = Math.max(1, view.height / 2 - inset);
  // Scale the ray so it just touches the inset rectangle.
  const s = Math.min(dx === 0 ? Infinity : hw / Math.abs(dx), dy === 0 ? Infinity : hh / Math.abs(dy));
  if (!Number.isFinite(s)) return null;
  let x = cx + dx * s;
  let y = cy + dy * s;
  const under = (px: number, py: number): boolean =>
    avoid !== null && px > avoid.x - inset && px < avoid.x + avoid.width + inset && py > avoid.y - inset && py < avoid.y + avoid.height + inset;
  if (avoid && under(x, y)) {
    // Slide along the edge the pin is on to just outside the overlay (the nearer side that still fits).
    const nearest = (v: number, lo: number, hi: number, a: number, b: number): number => {
      const fits = [a, b].filter((c) => c >= lo && c <= hi);
      return fits.length === 0 ? v : fits.reduce((best, c) => (Math.abs(c - v) < Math.abs(best - v) ? c : best));
    };
    const onTopOrBottom = Math.abs(Math.abs(y - cy) - hh) < Math.abs(Math.abs(x - cx) - hw);
    if (onTopOrBottom) x = nearest(x, cx - hw, cx + hw, avoid.x - inset, avoid.x + avoid.width + inset);
    else y = nearest(y, cy - hh, cy + hh, avoid.y - inset, avoid.y + avoid.height + inset);
  }
  return { x, y, angle: Math.atan2(target.y - y, target.x - x) };
};

export type CameraView = {
  mode: ViewMode;
  /** Device px per world px, for the renderer's camera. */
  zoom: number;
  /** World point at the centre of the view. */
  centre: Point;
  /** The visible world rectangle. */
  view: Rect;
  /** CSS px per tile at this zoom. */
  tilePx: number;
};

export type FollowCameraOptions = {
  /** World size in renderer px (the solo scene: 1,536 x 1,536). */
  world: Size;
  /** Renderer px per tile (the solo scene: 64). */
  tileWorldPx: number;
  worldTiles?: number;
  reducedMotion: () => boolean;
};

/**
 * Follows one target. Call `resize` whenever the field changes and `update`
 * once per rendered frame; apply the returned zoom and centre to the
 * renderer's camera. A resize re-centres at once (no easing), so a rotation
 * never pans.
 */
export class FollowCamera {
  private readonly options: FollowCameraOptions;
  private css: Size = { width: 1, height: 1 };
  private ratio = 1;
  private choice: { mode: ViewMode; tilePx: number } = { mode: 'full', tilePx: 1 };
  private centre: Point;
  private velocity: Point = { x: 0, y: 0 };
  private last: Point | null = null;
  private snap = true;
  private current: CameraView;

  constructor(options: FollowCameraOptions) {
    this.options = options;
    this.centre = { x: options.world.width / 2, y: options.world.height / 2 };
    this.current = this.fullView();
  }

  get mode(): ViewMode {
    return this.choice.mode;
  }

  /** The last view `update` produced. */
  get state(): CameraView {
    return this.current;
  }

  /** The field is `width` x `height` CSS px at `pixelRatio` device px per CSS px. */
  resize(width: number, height: number, pixelRatio: number): void {
    const css = { width: Math.max(1, width), height: Math.max(1, height) };
    const changed = css.width !== this.css.width || css.height !== this.css.height;
    this.css = css;
    this.ratio = Math.max(0.1, pixelRatio);
    this.choice = chooseView(this.css.width, this.css.height, this.options.worldTiles ?? 24);
    if (changed) this.snap = true;
  }

  /** Jump straight to the target on the next update (no easing). */
  jump(): void {
    this.snap = true;
  }

  private fullView(): CameraView {
    const { world } = this.options;
    const zoom = (Math.min(this.css.width, this.css.height) * this.ratio) / Math.max(world.width, world.height);
    const size = { width: (this.css.width * this.ratio) / zoom, height: (this.css.height * this.ratio) / zoom };
    const centre = { x: world.width / 2, y: world.height / 2 };
    return { mode: 'full', zoom, centre, view: viewRect(centre, size), tilePx: (zoom / this.ratio) * this.options.tileWorldPx };
  }

  /**
   * Advances the camera by `dtMs` toward `target` (world px). `intro` is
   * 0..1 from `introProgress` (1 = following; ignored in the full view).
   */
  update(target: Point, dtMs: number, intro = 1): CameraView {
    const reduced = this.options.reducedMotion();
    const dt = Math.max(0, Math.min(dtMs, 250));
    if (this.last && dt > 0) {
      const vx = ((target.x - this.last.x) * 1000) / dt;
      const vy = ((target.y - this.last.y) * 1000) / dt;
      this.velocity = { x: approach(this.velocity.x, vx, dt, VELOCITY_TAU_MS), y: approach(this.velocity.y, vy, dt, VELOCITY_TAU_MS) };
    }
    this.last = { x: target.x, y: target.y };

    if (this.choice.mode === 'full') {
      this.snap = false;
      this.current = this.fullView();
      return this.current;
    }

    const { world, tileWorldPx } = this.options;
    const zoom = (this.choice.tilePx * this.ratio) / tileWorldPx;
    const size = { width: (this.css.width * this.ratio) / zoom, height: (this.css.height * this.ratio) / zoom };
    const ahead = reduced ? { x: 0, y: 0 } : lookAhead(this.velocity, size);
    const desired = clampCentre({ x: target.x + ahead.x, y: target.y + ahead.y }, size, world);
    if (this.snap || reduced) {
      this.centre = desired;
      this.snap = false;
    } else {
      this.centre = { x: approach(this.centre.x, desired.x, dt, FOLLOW_TAU_MS), y: approach(this.centre.y, desired.y, dt, FOLLOW_TAU_MS) };
    }

    const p = reduced ? 1 : clamp(intro, 0, 1);
    if (p >= 1) {
      this.current = { mode: 'follow', zoom, centre: this.centre, view: viewRect(this.centre, size), tilePx: this.choice.tilePx };
      return this.current;
    }
    // Intro: zoom geometrically from the whole map and slide the centre in with it.
    const full = this.fullView();
    const z = Math.exp(Math.log(full.zoom) + (Math.log(zoom) - Math.log(full.zoom)) * p);
    const s = { width: (this.css.width * this.ratio) / z, height: (this.css.height * this.ratio) / z };
    const mid = clampCentre(
      { x: full.centre.x + (this.centre.x - full.centre.x) * p, y: full.centre.y + (this.centre.y - full.centre.y) * p },
      s,
      world
    );
    this.current = { mode: 'follow', zoom: z, centre: mid, view: viewRect(mid, s), tilePx: (z / this.ratio) * tileWorldPx };
    return this.current;
  }
}
