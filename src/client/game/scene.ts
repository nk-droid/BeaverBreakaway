import * as Phaser from 'phaser';
import type { GameEvent } from '../../shared/contracts/engine.ts';
import type { BridgeSpec } from '../../shared/contracts/manifest.ts';
import { buildTarget } from '../../shared/game/index.ts';
import {
  BEAVER,
  BEAVER_POSE,
  BORDER_TINT,
  BEAVER_TAIL,
  beaverFrame,
  bridgeBox,
  facingAngle,
  growFromEnd,
  inRect,
  layoutProps,
  LODGE,
  lodgeBase,
  LOG,
  projectPoint,
  ripplePoints,
  STAKE,
  TILE_PX,
  unitsToPx,
  uprightAngle,
  viewOf,
  waterTiles,
  WORLD_PX,
  type BridgeArt,
  type PropSprite,
} from './art.ts';
import { LODGE_SCALE, sceneArt, type SceneArt } from './art/prepaint.ts';
import { edgePin, FollowCamera, introProgress, type CameraView } from './camera.ts';
import { HOME_PIN_CSS, HOME_PIN_PX, paintHomePin } from './guide.ts';
import { buildFailShort, RETURN_HOME_MS } from './hud.ts';
import type { MiniMap } from './minimap.ts';
import type { SceneRuntime } from './scene-runtime.ts';
import { logBounce, ropeSag, TrainPath, type Pose } from './train.ts';

/**
 * Renders the runtime's engine state. Everything here is presentation: it
 * reads state and events after each simulation step and never writes back.
 * A field big enough for the whole 24 x 24 world at a readable size shows
 * all of it; a smaller one (phones) zooms in and follows the beaver, with a
 * mini-map of the whole world and an edge pin pointing home (D-039, see
 * camera.ts). The camera never touches the simulation.
 *
 * Depth: the ground, water shimmer, bridge decks and the bank ring lie flat;
 * shadows sit on top of them; everything that stands up (the beaver, its
 * logs, trees, rocks, the lodge, stakes and front bridge rails) is y-sorted
 * by its ground point, so the beaver walks behind a tree it is north of and
 * in front of one it is south of. A tall prop the beaver is hidden behind
 * fades so the beaver stays readable.
 */

const D = {
  ground: 0,
  caustics: 1,
  ripples: 1.5,
  deck: 2,
  outline: 3,
  ring: 4,
  shadows: 5,
  rope: 9,
  sorted: 10,
  badge: 40,
  fx: 45,
  arrow: 46,
  label: 50,
} as const;

const sortedDepth = (y: number): number => D.sorted + y / WORLD_PX;

type Particle = {
  img: Phaser.GameObjects.Image;
  vx: number;
  vy: number;
  life: number;
  age: number;
  spin: number;
  scale0: number;
  scale1: number;
  gravity: number;
};

type Flyer = { img: Phaser.GameObjects.Image; from: { x: number; y: number }; to: { x: number; y: number }; delay: number; age: number; dur: number };

type Label = { text: Phaser.GameObjects.Text; age: number; life: number; x: number; y: number };

/**
 * Sprite scales. The 24-tile world is only ~375 px wide on a phone, so
 * actors and text are drawn larger than their tile footprint to stay
 * legible; collision is the engine's and is unaffected.
 */
const S = { beaver: 1.7, log: 1.3, trainLog: 0.98, lodge: LODGE_SCALE, stake: 1.3, badge: 1.15, badgeTarget: 1.5 } as const;

/** Walk-cycle frame length in world px travelled. */
const STRIDE_PX = 15;
/** A tall prop in front of the beaver fades to this (the lodge a little less). */
const FADED = 0.55;
const FADED_LODGE = 0.7;

type BridgeView = {
  spec: BridgeSpec;
  box: ReturnType<typeof bridgeBox>;
  art: BridgeArt;
  deck: Phaser.GameObjects.Image;
  rail: Phaser.GameObjects.Image | null;
  outline: Phaser.GameObjects.Graphics;
  badge: Phaser.GameObjects.Image;
  badgeY: number;
  stakes: Phaser.GameObjects.Image[];
  dustAt: number;
  /** Planks run out from the far end (east or south) of the box. */
  fromEnd: boolean;
};

type Tall = {
  img: Phaser.GameObjects.Image;
  /** Ground point and visual box (world px), for occlusion. */
  y: number;
  box: { x: number; y: number; w: number; h: number };
  alpha: number;
};

type Carried = { img: Phaser.GameObjects.Image; shadow: Phaser.GameObjects.Image };

const LABEL_STYLE: Phaser.Types.GameObjects.Text.TextStyle = {
  fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  fontSize: '64px',
  fontStyle: '800',
  color: '#fff6e3',
  stroke: '#3a2313',
  strokeThickness: 14,
};

export type SceneOptions = {
  reducedMotion: () => boolean;
  /** Device px per CSS px of the canvas (defaults to 1). */
  pixelRatio?: () => number;
  /** The mini-map over the field, fed from the engine state each frame. */
  minimap?: MiniMap | null;
};

/** World px per world unit (engine positions are 1,024 units per tile). */
const PX_PER_UNIT = TILE_PX / 1024;

export class RiverScene extends Phaser.Scene {
  private readonly runtime: SceneRuntime;
  private readonly options: SceneOptions;
  private beaver!: Phaser.GameObjects.Image;
  private beaverShadow!: Phaser.GameObjects.Image;
  private rope!: Phaser.GameObjects.Graphics;
  private ring!: Phaser.GameObjects.Graphics;
  private lodge!: Phaser.GameObjects.Image;
  private lodgeTall!: Tall;
  private arrow!: Phaser.GameObjects.Image;
  private homePin!: Phaser.GameObjects.Image;
  private homePinArrow!: Phaser.GameObjects.Image;
  private follow!: FollowCamera;
  private css = { width: 1, height: 1 };
  private minimapShown = false;
  private readonly logs = new Map<string, Carried>();
  private readonly train: Carried[] = [];
  private readonly trainJoin = new Map<string, { from: { x: number; y: number }; age: number }>();
  private lastTrain: { x: number; y: number }[] = [];
  private readonly path = new TrainPath();
  private readonly bridges: BridgeView[] = [];
  private readonly talls: Tall[] = [];
  private ripples: { img: Phaser.GameObjects.Image; x: number; y: number; phase: number }[] = [];
  private caustics: { a: Phaser.GameObjects.Image; b: Phaser.GameObjects.Image; phase: number }[] = [];
  private readonly particles: Particle[] = [];
  private readonly flyers: Flyer[] = [];
  private readonly labels: Label[] = [];
  private angle = Math.PI / 2;
  private walk = 0;
  private lastPose = { x: 0, y: 0 };
  private lodgeBounce = 0;
  private smokeAt = 0;
  private lodgePx = { x: 0, y: 0 };
  private worldLogCount = -1;
  private art!: SceneArt;

  constructor(runtime: SceneRuntime, options: SceneOptions) {
    super({ key: 'river' });
    this.runtime = runtime;
    this.options = options;
  }

  private get reduced(): boolean {
    return this.options.reducedMotion();
  }

  // ---------------------------------------------------------------- setup

  private addCanvas(key: string, canvas: HTMLCanvasElement): void {
    if (!this.textures.exists(key)) this.textures.addCanvas(key, canvas);
  }

  /** Adds a prop texture and returns a sprite factory standing on its ground point. */
  private propTexture(key: string, sprite: PropSprite): (x: number, y: number, scale: number) => { img: Phaser.GameObjects.Image; box: Tall['box'] } {
    this.addCanvas(key, sprite.canvas);
    const w = sprite.canvas.width;
    const h = sprite.canvas.height;
    return (x, y, scale) => {
      const img = this.add
        .image(x, y, key)
        .setOrigin(sprite.ox / w, sprite.oy / h)
        .setScale(scale / sprite.res)
        .setDepth(sortedDepth(y));
      const b = sprite.bounds;
      return { img, box: { x: x + b.left * scale, y: y + b.top * scale, w: (b.right - b.left) * scale, h: (b.bottom - b.top) * scale } };
    };
  }

  create(): void {
    const manifest = this.runtime.session.manifest;
    const add = (key: string, canvas: HTMLCanvasElement): void => this.addCanvas(key, canvas);
    const props = layoutProps(manifest);
    const base = lodgeBase(manifest);
    // Painted ahead (during loading) when the shell prepared this challenge; painted now otherwise.
    const art = sceneArt(manifest);
    this.art = art;
    const kit = art.kit;
    add('bb-terrain', art.terrain);
    for (const [name, canvas] of Object.entries(art.pieces)) add(`bb-${name}`, canvas);
    if (!this.textures.exists('bb-beaver')) {
      const atlas = this.runtime.playerAtlas?.(art.beaver) ?? art.beaver;
      const texture = this.textures.addCanvas('bb-beaver', atlas.canvas);
      for (const f of atlas.frames) texture?.add(f.name, 0, f.x, f.y, f.w, f.h);
    }

    this.cameras.main.setBackgroundColor('#3f6b35');
    this.add.image(0, 0, 'bb-terrain').setOrigin(0, 0).setDepth(D.ground);

    // Caustic light on every water tile: two patterns cross-fading in a wave.
    this.caustics = waterTiles(manifest).map((t) => {
      const make = (key: string): Phaser.GameObjects.Image =>
        this.add.image(t.x, t.y, key).setOrigin(0, 0).setDepth(D.caustics).setBlendMode(Phaser.BlendModes.ADD).setAlpha(0);
      return { a: make('bb-caustic-0'), b: make('bb-caustic-1'), phase: t.x / 90 - t.y / 140 };
    });
    this.ripples = ripplePoints(manifest).map((p) => ({
      img: this.add.image(p.x, p.y, 'bb-ripple').setDepth(D.ripples).setAlpha(0.5).setScale(1.1),
      ...p,
    }));

    for (const spec of manifest.bridges) this.bridges.push(this.makeBridge(spec));

    // Trees, pines and rocks stand on their tiles and y-sort with the beaver
    // (the border forest nothing walks behind is already in the ground).
    const factories = {
      tree: kit.tree.map((sprite, v) => this.propTexture(`bb-tree-${v}`, sprite)),
      pine: kit.pine.map((sprite, v) => this.propTexture(`bb-pine-${v}`, sprite)),
      birch: kit.birch.map((sprite, v) => this.propTexture(`bb-birch-${v}`, sprite)),
      rock: kit.rock.map((sprite, v) => this.propTexture(`bb-rock-${v}`, sprite)),
    };
    for (const p of props) {
      if (p.baked) continue;
      const { img, box } = factories[p.kind][p.variant]!(p.x, p.y, p.scale);
      // The border forest sits in deeper shade.
      if (p.border) img.setTint(BORDER_TINT);
      if (p.kind !== 'rock' && !p.border) this.talls.push({ img, y: p.y, box, alpha: 1 });
    }

    this.lodgePx = { x: unitsToPx(manifest.lodge.positionX), y: unitsToPx(manifest.lodge.positionY) };
    this.ring = this.add.graphics().setDepth(D.ring);
    // The lodge sits behind its bank ring: the door opens onto the deposit yard.
    const lodge = this.propTexture('bb-lodge', kit.lodge)(base.x, base.y, S.lodge);
    this.lodge = lodge.img;
    this.lodgeTall = { img: lodge.img, y: base.y, box: lodge.box, alpha: 1 };
    this.talls.push(this.lodgeTall);

    for (const log of manifest.logs) {
      const x = unitsToPx(log.positionX);
      const y = unitsToPx(log.positionY);
      const angle = ((log.id.charCodeAt(log.id.length - 1) * 37) % 60) - 30;
      const shadow = this.add
        .image(x + 3, y + 5, 'bb-shadow')
        .setAngle(angle)
        .setScale(0.62 * S.log, 0.42 * S.log)
        .setDepth(D.shadows);
      const img = this.add
        .image(x, y, 'bb-log')
        .setAngle(angle)
        .setScale(S.log / LOG.res)
        .setDepth(sortedDepth(y));
      this.logs.set(log.id, { img, shadow });
    }

    this.rope = this.add.graphics().setDepth(D.rope);
    for (let i = 0; i < this.runtime.driver.game.context.rules.carryLimit; i += 1) {
      this.train.push({
        img: this.add.image(0, 0, 'bb-log').setVisible(false).setScale(S.trainLog / LOG.res),
        shadow: this.add.image(0, 0, 'bb-shadow').setVisible(false).setScale(0.55 * S.trainLog, 0.4 * S.trainLog).setDepth(D.shadows),
      });
    }
    const start = this.runtime.driver.pose(1);
    this.path.reset(start.x, start.y);
    this.lastPose = { x: unitsToPx(start.x), y: unitsToPx(start.y) };
    this.angle = facingAngle(this.runtime.driver.game.state.facing);
    this.beaverShadow = this.add.image(this.lastPose.x, this.lastPose.y, 'bb-shadow').setDepth(D.shadows).setAlpha(0.95);
    this.beaver = this.add
      .image(this.lastPose.x, this.lastPose.y, 'bb-beaver', beaverFrame(viewOf(this.angle), BEAVER_POSE.idle))
      .setOrigin(BEAVER.ox / BEAVER.w, BEAVER.oy / BEAVER.h)
      .setScale(S.beaver / BEAVER.res);
    this.arrow = this.add.image(0, 0, 'bb-arrow').setDepth(D.arrow).setVisible(false);
    if (!this.textures.exists('bb-home-pin')) add('bb-home-pin', paintHomePin());
    this.homePin = this.add.image(0, 0, 'bb-home-pin').setDepth(D.arrow).setVisible(false);
    this.homePinArrow = this.add.image(0, 0, 'bb-arrow').setDepth(D.arrow).setVisible(false);

    this.follow = new FollowCamera({ world: { width: WORLD_PX, height: WORLD_PX }, tileWorldPx: TILE_PX, reducedMotion: () => this.reduced });
    this.fit();
    this.scale.on('resize', () => this.fit());
    this.runtime.extension?.create(this, {
      sortedDepth,
      depth: D,
      scale: S,
      reducedMotion: () => this.reduced,
      pixelRatio: () => this.options.pixelRatio?.() ?? 1,
    });
    this.draw(1, 0, 0);
  }

  private get ratio(): number {
    return Math.max(0.1, this.options.pixelRatio?.() ?? 1);
  }

  /**
   * The field changed size: choose the full view or the follow camera for
   * it and re-centre at once (no pan). Only the view changes; the round,
   * its tick and its input never see a resize.
   */
  fit(): void {
    const ratio = this.ratio;
    this.css = { width: this.scale.width / ratio, height: this.scale.height / ratio };
    this.follow.resize(this.css.width, this.css.height, ratio);
    this.applyCamera(this.follow.update(this.lastPose, 0, this.intro()));
    this.minimapShown = this.wantMinimap();
    this.options.minimap?.layout(this.css.width, this.css.height, this.minimapShown);
  }

  private intro(): number {
    return introProgress(this.runtime.session.clock.now(), this.runtime.driver.startAtMs, this.reduced);
  }

  /** The mini-map shows while the camera follows (once the opening overview has mostly eased in). */
  private wantMinimap(): boolean {
    return this.follow.mode === 'follow' && this.intro() >= 0.5;
  }

  private applyCamera(view: CameraView): void {
    const camera = this.cameras.main;
    if (camera.zoom !== view.zoom) camera.setZoom(view.zoom);
    camera.centerOn(view.centre.x, view.centre.y);
  }

  /** The world rectangle size the camera shows (changes only with the field size, D-039). */
  worldView(): { width: number; height: number } {
    const camera = this.cameras.main;
    return { width: Math.round(camera.width / camera.zoom), height: Math.round(camera.height / camera.zoom) };
  }

  /** Debug and test hook: the camera's mode, zoom, centre and visible rectangle (world px). */
  cameraView(): CameraView {
    return this.follow.state;
  }

  private makeBridge(spec: BridgeSpec): BridgeView {
    const box = bridgeBox(spec);
    const length = box.horizontal ? box.w : box.h;
    const art = this.art.bridge(length, box.horizontal);
    const key = `bb-deck-${spec.id}`;
    this.addCanvas(key, art.deck);
    const left = box.x - art.ox;
    const top = box.y - art.oy;
    const deck = this.add.image(left, top, key).setOrigin(0, 0).setDepth(D.deck).setAlpha(0);
    let rail: Phaser.GameObjects.Image | null = null;
    if (art.rail) {
      this.addCanvas(`${key}-rail`, art.rail);
      rail = this.add
        .image(left, top, `${key}-rail`)
        .setOrigin(0, 0)
        .setDepth(sortedDepth(box.y + box.h - 8))
        .setAlpha(0);
    }
    const outline = this.add.graphics().setDepth(D.outline);
    outline.lineStyle(5, 0xfff6e3, 0.95);
    const inset = 6;
    const x0 = box.x + (box.horizontal ? -4 : inset);
    const y0 = box.y + (box.horizontal ? inset : -4);
    const w = box.horizontal ? box.w + 8 : box.w - inset * 2;
    const h = box.horizontal ? box.h - inset * 2 : box.h + 8;
    const dash = 12;
    const gap = 8;
    const edge = (ax: number, ay: number, bx: number, by: number): void => {
      const len = Math.hypot(bx - ax, by - ay);
      for (let d = 0; d < len; d += dash + gap) {
        const e = Math.min(len, d + dash);
        outline.beginPath();
        outline.moveTo(ax + ((bx - ax) * d) / len, ay + ((by - ay) * d) / len);
        outline.lineTo(ax + ((bx - ax) * e) / len, ay + ((by - ay) * e) / len);
        outline.strokePath();
      }
    };
    edge(x0, y0, x0 + w, y0);
    edge(x0 + w, y0, x0 + w, y0 + h);
    edge(x0 + w, y0 + h, x0, y0 + h);
    edge(x0, y0 + h, x0, y0);
    const badgeKey = `bb-badge-${spec.cost}`;
    this.addCanvas(badgeKey, this.art.badge(spec.cost));
    // Above an east-west bridge (its anchors are at the sides); beside a
    // north-south one, so it never covers a beaver standing at an anchor.
    const badgeX = box.horizontal ? box.x + box.w / 2 : box.x + box.w > WORLD_PX - TILE_PX * 2 ? box.x - 44 : box.x + box.w + 44;
    const badgeY = !box.horizontal ? box.y + box.h / 2 : box.y < TILE_PX * 1.5 ? box.y + box.h + 40 : box.y - 40;
    const badge = this.add.image(badgeX, badgeY, badgeKey).setDepth(D.badge).setScale(S.badge);
    const stakes = spec.anchors.map((anchor) => {
      const x = unitsToPx(anchor.positionX);
      const y = unitsToPx(anchor.positionY);
      return this.add
        .image(x, y, 'bb-stake')
        .setOrigin(STAKE.ox / STAKE.w, STAKE.oy / STAKE.h)
        .setScale(S.stake / STAKE.res)
        // A beaver standing at its anchor to build stays in front of the stake.
        .setDepth(sortedDepth(y - TILE_PX * 0.4));
    });
    return { spec, box, art, deck, rail, outline, badge, badgeY, stakes, dustAt: 0, fromEnd: false };
  }

  // ---------------------------------------------------------------- frame

  override update(time: number, delta: number): void {
    const result = this.runtime.frame(this.runtime.session.clock.now());
    for (const event of result.events) this.onEvent(event, time);
    this.draw(result.alpha, time, delta);
    this.runtime.extension?.draw(result.alpha, time, delta);
  }

  private trainPositions(): { x: number; y: number }[] {
    return this.lastTrain;
  }

  private onEvent(event: GameEvent, time: number): void {
    const few = this.reduced;
    switch (event.type) {
      case 'pickup': {
        const log = this.logs.get(event.logId);
        if (log) {
          log.img.setVisible(false);
          log.shadow.setVisible(false);
          this.burst('bb-chip', log.img.x, log.img.y, few ? 1 : 5, 90, 420);
          this.trainJoin.set(event.logId, { from: { x: log.img.x, y: log.img.y }, age: 0 });
        }
        break;
      }
      case 'capacityReached':
        this.label('Full!', this.lastPose.x, this.lastPose.y - 60, 1300);
        break;
      case 'deposit': {
        const positions = this.trainPositions();
        const door = { x: this.lodgePx.x, y: this.lodgePx.y - TILE_PX * 0.45 };
        positions.slice(0, event.count).forEach((from, i) => this.fly(from, door, i * 45));
        const after = event.count * 45 + 240;
        this.time.delayedCall(after, () => {
          this.burst('bb-spark', door.x, door.y - 40, few ? 2 : 10, 260, 700);
          this.label(`+${event.count}`, door.x, door.y - 150, 1500, 84);
          if (!this.reduced) {
            this.lodgeBounce = 1;
            if (event.count >= 6) this.cameras.main.shake(140, 0.0035);
          }
        });
        break;
      }
      case 'buildStart': {
        const view = this.bridges.find((b) => b.spec.id === event.bridgeId);
        const positions = this.trainPositions();
        const carriedBefore = this.runtime.driver.game.state.carried.length + event.cost;
        if (view) {
          view.fromEnd = growFromEnd(view.box, this.lastPose);
          const target = { x: view.box.x + view.box.w / 2, y: view.box.y + view.box.h / 2 };
          positions.slice(Math.max(0, carriedBefore - event.cost), carriedBefore).forEach((from, i) => this.fly(from, target, i * 60));
        }
        break;
      }
      case 'buildFail':
        // Above the cost badge, which sits over the bridge the beaver is next to.
        this.label(buildFailShort(event), this.lastPose.x, this.lastPose.y - 118, 1700, 50);
        break;
      case 'bridgeOpen': {
        const view = this.bridges.find((b) => b.spec.id === event.bridgeId);
        if (view) this.splash(view, few);
        break;
      }
      case 'finished':
        void time;
        break;
    }
  }

  /** A bridge opens: dust along the deck, a splash and rings on the water either side. */
  private splash(view: BridgeView, few: boolean): void {
    const { box } = view;
    const n = few ? 1 : 6;
    for (let i = 0; i < n; i += 1) {
      const t = (i + 0.5) / n;
      const x = box.horizontal ? box.x + box.w * t : box.x + box.w / 2;
      const y = box.horizontal ? box.y + box.h / 2 : box.y + box.h * t;
      this.burst('bb-puff', x, y, 1, 40, 600, 1.3);
    }
    if (!few) {
      const sides = box.horizontal
        ? [
            { x: box.x + box.w * 0.3, y: box.y + box.h + 6 },
            { x: box.x + box.w * 0.7, y: box.y - 2 },
          ]
        : [
            { x: box.x - 6, y: box.y + box.h * 0.35 },
            { x: box.x + box.w + 6, y: box.y + box.h * 0.65 },
          ];
      for (const s of sides) {
        this.spawn('bb-ring', s.x, s.y, 0, 0, 700, 0.6, 2.2, 0, 0.9);
        this.burst('bb-drop', s.x, s.y, 4, 120, 500, 1);
      }
    }
    this.burst('bb-spark', box.x + box.w / 2, box.y + box.h / 2, few ? 1 : 5, 200, 600);
  }

  private draw(alpha: number, time: number, delta: number): void {
    const driver = this.runtime.driver;
    const state = driver.game.state;
    const reduced = this.reduced;
    const pose = driver.pose(alpha);
    const px = { x: unitsToPx(pose.x), y: unitsToPx(pose.y) };

    // Events processed while the page was hidden never reach the scene, so
    // the world logs are reconciled with the engine whenever their count changes.
    const minimap = this.options.minimap ?? null;
    // In a live match logs can also move (a bump scatters them), signalled by logsVersion.
    const logsVersion = this.runtime.logsVersion?.() ?? state.worldLogs.length;
    if (logsVersion !== this.worldLogCount) {
      this.worldLogCount = logsVersion;
      const present = new Set(state.worldLogs);
      for (const [id, log] of this.logs) {
        log.img.setVisible(present.has(id));
        log.shadow.setVisible(present.has(id));
        const at = present.has(id) ? this.runtime.logAt?.(id) : null;
        if (at) {
          const x = unitsToPx(at.x);
          const y = unitsToPx(at.y);
          log.img.setPosition(x, y).setDepth(sortedDepth(y));
          log.shadow.setPosition(x + 3, y + 5);
        }
      }
      if (minimap) {
        const positions = driver.game.context.logPositions;
        const ground = state.worldLogs.flatMap((id) => {
          const at = positions.get(id);
          return at ? [{ x: at.x, y: at.y, id }] : [];
        });
        minimap.setLogs(ground);
      }
    }

    // Beaver: turn smoothly through the eight drawn facings toward the engine's facing.
    const target = facingAngle(state.facing);
    let diff = target - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    this.angle += reduced ? diff : diff * Math.min(1, delta / 70);
    const view = viewOf(this.angle);
    const moved = Math.hypot(px.x - this.lastPose.x, px.y - this.lastPose.y);
    this.walk += moved;
    const walking = moved > 0.01;
    const constructing = state.construction !== null;
    let pose8: number = BEAVER_POSE.idle;
    let breathe = 0;
    if (constructing) {
      pose8 = reduced ? BEAVER_POSE.build[0] : BEAVER_POSE.build[Math.floor(time / 120) % 2]!;
    } else if (walking) {
      const step = Math.floor(this.walk / STRIDE_PX);
      // Reduced motion keeps the legs stepping but drops the bob (contact poses only).
      pose8 = reduced ? (step % 2 === 0 ? 1 : 3) : BEAVER_POSE.walk[step % 4]!;
    } else if (!reduced) {
      breathe = Math.sin(time / 520) * 0.018;
    }
    const k = S.beaver / BEAVER.res;
    this.beaver
      .setFrame(beaverFrame(view, pose8))
      .setPosition(px.x, px.y)
      .setScale(k * (1 - breathe * 0.5), k * (1 + breathe))
      .setDepth(sortedDepth(px.y) + 0.001);
    // Its shadow: long when side-on, short and deep when facing up or down the screen.
    const side = Math.abs(Math.cos(this.angle));
    this.beaverShadow.setPosition(px.x + 4, px.y + 3).setScale(0.8 + 0.6 * side, 1.25 - 0.25 * side);
    this.lastPose = px;

    // Camera: the full view on big fields; on small ones it follows the beaver (D-039).
    const intro = this.intro();
    const cam = this.follow.update(px, delta, intro);
    this.applyCamera(cam);

    // Log train along the recorded path: each log bobs a little as the beaver walks,
    // and the rope sags between them.
    this.path.push(pose.x, pose.y);
    const carried = state.carried;
    const slots: Pose[] = this.path.slots(carried.length, pose);
    const positions: { x: number; y: number }[] = [];
    const tail = projectPoint(BEAVER_TAIL, this.angle);
    const ropePoints: { x: number; y: number }[] = [{ x: px.x + tail.x * S.beaver, y: px.y + tail.y * S.beaver }];
    this.train.forEach((log, i) => {
      const slot = slots[i];
      const id = carried[i];
      if (!slot || id === undefined) {
        log.img.setVisible(false);
        log.shadow.setVisible(false);
        return;
      }
      const sway = reduced ? 0 : Math.sin(time / 160 + i * 0.9) * 2.5;
      let x = unitsToPx(slot.x) - Math.sin(slot.angle) * sway;
      let y = unitsToPx(slot.y) + Math.cos(slot.angle) * sway;
      let lift = reduced || !walking ? 0 : logBounce(this.walk, i);
      const join = this.trainJoin.get(id);
      if (join) {
        join.age += delta;
        const t = Math.min(1, join.age / 220);
        const e = 1 - (1 - t) * (1 - t);
        x = join.from.x + (x - join.from.x) * e;
        y = join.from.y + (y - join.from.y) * e;
        lift += Math.sin(t * Math.PI) * 18;
        if (t >= 1) this.trainJoin.delete(id);
      }
      const rotation = uprightAngle(slot.angle);
      log.img.setVisible(true).setPosition(x, y - lift).setRotation(rotation).setDepth(sortedDepth(y));
      log.shadow.setVisible(true).setPosition(x + 3, y + 4).setRotation(rotation).setAlpha(1 - Math.min(0.5, lift / 30));
      ropePoints.push({ x, y: y - lift - 1 });
      positions.push({ x, y });
    });
    this.rope.clear();
    if (positions.length > 0) {
      const sag = reduced ? 3 : 3 + Math.sin(time / 300) * 0.8;
      const curve: { x: number; y: number }[] = [ropePoints[0]!];
      for (let i = 1; i < ropePoints.length; i += 1) curve.push(...ropeSag(ropePoints[i - 1]!, ropePoints[i]!, sag, 5).slice(1));
      for (const [width, color, a] of [
        [5, 0x3a2313, 0.9],
        [2.4, 0xecd8a8, 1],
      ] as const) {
        this.rope.lineStyle(width, color, a);
        this.rope.beginPath();
        this.rope.moveTo(curve[0]!.x, curve[0]!.y);
        for (const p of curve.slice(1)) this.rope.lineTo(p.x, p.y);
        this.rope.strokePath();
      }
    }
    this.rope.setVisible(positions.length > 0);
    this.lastTrain = positions;

    // Bridges: dashed and badged when closed, planks running out from the
    // builder's bank while building, railed when open.
    const targetBridge = !state.finished && state.construction === null ? buildTarget(driver.game) : null;
    for (const view of this.bridges) {
      const status = state.bridges[view.spec.id];
      const targeted = targetBridge?.bridgeId === view.spec.id;
      if (status === 'OPEN') {
        view.deck.setAlpha(1).setCrop();
        view.rail?.setAlpha(1).setCrop();
        view.outline.setVisible(false);
        view.badge.setVisible(false);
      } else if (status === 'BUILDING') {
        const left = this.runtime.bridgeTicksLeft?.(view.spec.id) ?? state.construction?.ticksLeft ?? 0;
        const total = driver.game.context.rules.buildTicks;
        const progress = Math.min(1, (total - left + alpha) / total);
        this.cropBridge(view, progress);
        view.outline.setVisible(true).setAlpha(0.6);
        view.badge.setVisible(false);
        if (!reduced && time - view.dustAt > 110) {
          view.dustAt = time;
          const t = view.fromEnd ? 1 - progress : progress;
          const x = view.box.horizontal ? view.box.x + view.box.w * t : view.box.x + view.box.w / 2;
          const y = view.box.horizontal ? view.box.y + view.box.h / 2 : view.box.y + view.box.h * t;
          this.burst('bb-chip', x, y, 2, 70, 360);
        }
      } else {
        const pulse = reduced ? 0.5 : 0.38 + Math.sin(time / 260) * 0.14;
        view.deck.setAlpha(targeted ? pulse : 0).setCrop();
        view.rail?.setAlpha(targeted ? pulse : 0).setCrop();
        view.outline.setVisible(true).setAlpha(targeted ? 1 : 0.75);
        const bob = targeted && !reduced ? Math.sin(time / 180) * 4 : 0;
        view.badge.setVisible(true).setScale(targeted ? S.badgeTarget : S.badge).setY(view.badgeY + bob);
      }
    }

    // Lodge ring: brighter while carrying, urgent near the end.
    const timeLeft = driver.timeLeftMs(this.runtime.session.clock.now());
    const homeward = carried.length > 0 && timeLeft > 0 && timeLeft <= RETURN_HOME_MS;
    const ringRadius = unitsToPx(driver.game.context.manifest.lodge.bankRadius);
    const ringAlpha = carried.length === 0 ? 0.45 : reduced ? 0.95 : 0.6 + Math.sin(time / (homeward ? 120 : 300)) * 0.35;
    this.ring.clear();
    this.ring.fillStyle(0xfff6e3, carried.length > 0 ? 0.14 : 0.06);
    this.ring.fillCircle(this.lodgePx.x, this.lodgePx.y, ringRadius);
    this.ring.lineStyle(homeward ? 10 : 7, homeward ? 0xf6b94f : 0xfff6e3, ringAlpha);
    const dashes = 22;
    for (let i = 0; i < dashes; i += 1) {
      const a0 = (i / dashes) * Math.PI * 2 + (reduced ? 0 : time / 4000);
      this.ring.beginPath();
      this.ring.arc(this.lodgePx.x, this.lodgePx.y, ringRadius, a0, a0 + (Math.PI * 2) / dashes / 1.8);
      this.ring.strokePath();
    }

    // Lodge bounce after a deposit, and a little chimney smoke.
    this.lodgeBounce = Math.max(0, this.lodgeBounce - delta / 260);
    const squash = Math.sin(this.lodgeBounce * Math.PI) * 0.06;
    const lk = S.lodge / LODGE.res;
    this.lodge.setScale(lk * (1 + squash), lk * (1 - squash));
    if (!reduced && time - this.smokeAt > 900) {
      this.smokeAt = time;
      const mouth = { x: this.lodge.x + LODGE.chimney.x * S.lodge, y: this.lodge.y + LODGE.chimney.y * S.lodge };
      this.spawn('bb-puff', mouth.x, mouth.y - 4, 6 - Math.random() * 12, -30, 2200, 0.7, 1.9, 0, 0.55);
    }

    // Tall props the beaver is behind fade so it stays readable.
    const body = { x: px.x, y: px.y - 14 };
    for (const tall of this.talls) {
      const hidden = tall.y > px.y && inRect(body, tall.box);
      const want = hidden ? (tall === this.lodgeTall ? FADED_LODGE : FADED) : 1;
      if (tall.alpha === want) continue;
      tall.alpha = reduced ? want : tall.alpha + Math.sign(want - tall.alpha) * Math.min(Math.abs(want - tall.alpha), delta / 250);
      tall.img.setAlpha(tall.alpha);
    }

    // Home arrow in the final seconds.
    if (homeward) {
      const dx = this.lodgePx.x - px.x;
      const dy = this.lodgePx.y - px.y;
      const dist = Math.hypot(dx, dy);
      const show = dist > ringRadius;
      const a = Math.atan2(dy, dx);
      const r = 96 + (reduced ? 0 : Math.sin(time / 140) * 6);
      this.arrow.setScale(2.4);
      this.arrow.setVisible(show).setPosition(px.x + Math.cos(a) * r, px.y + Math.sin(a) * r).setRotation(a);
    } else {
      this.arrow.setVisible(false);
    }

    // Following, with the lodge out of view while carrying (or in the final
    // seconds): a home badge pinned to the view's edge, arrow pointing at it.
    this.drawHomePin(cam, intro >= 1 && !state.finished && (carried.length > 0 || homeward), time);

    // The mini-map: logs (above), bridges, the beaver and the visible area.
    if (minimap) {
      const show = this.wantMinimap();
      if (show !== this.minimapShown) {
        this.minimapShown = show;
        minimap.layout(this.css.width, this.css.height, show);
      }
      minimap.setBridges(state.bridges);
      const self = { x: pose.x, y: pose.y, facing: state.facing };
      minimap.setBeavers(this.runtime.minimapBeavers?.(self) ?? [{ ...self, self: true }]);
      const v = cam.view;
      minimap.setView(cam.mode === 'follow' ? { x: v.x / PX_PER_UNIT, y: v.y / PX_PER_UNIT, width: v.width / PX_PER_UNIT, height: v.height / PX_PER_UNIT } : null);
      minimap.setFocus(this.toField(cam, px));
      minimap.frame(time);
    }

    // Water: ripples drift and caustics shimmer (both hold still under reduced motion).
    for (const ripple of this.ripples) {
      if (reduced) {
        ripple.img.setPosition(ripple.x, ripple.y).setAlpha(0.45);
      } else {
        ripple.img
          .setPosition(ripple.x + Math.sin(time / 1100 + ripple.phase) * 5, ripple.y + Math.sin(time / 1700 + ripple.phase) * 1.5)
          .setAlpha(0.3 + (Math.sin(time / 800 + ripple.phase) + 1) * 0.22);
      }
    }
    for (const c of this.caustics) {
      const wave = reduced ? 0 : Math.sin(time / 1500 + c.phase);
      c.a.setAlpha(0.09 + 0.07 * wave);
      c.b.setAlpha(0.09 - 0.07 * wave);
    }

    this.stepEffects(delta);
  }

  /** A world point in field CSS px under the camera view `cam`. */
  private toField(cam: CameraView, p: { x: number; y: number }): { x: number; y: number } {
    return { x: ((p.x - cam.view.x) / cam.view.width) * this.css.width, y: ((p.y - cam.view.y) / cam.view.height) * this.css.height };
  }

  private drawHomePin(cam: CameraView, wanted: boolean, time: number): void {
    // World px per CSS px at this zoom: the badge keeps one on-screen size.
    const k = cam.view.width / this.css.width;
    const rect = this.options.minimap?.rect ?? null;
    const avoid = rect ? { x: cam.view.x + rect.x * k, y: cam.view.y + rect.y * k, width: rect.width * k, height: rect.height * k } : null;
    // The lodge still counts as in view while about half of the house shows past the edge.
    const pin = wanted && cam.mode === 'follow' ? edgePin(cam.view, this.lodgePx, 40 * k, avoid, -TILE_PX * 0.4) : null;
    if (!pin) {
      this.homePin.setVisible(false);
      this.homePinArrow.setVisible(false);
      return;
    }
    const nudge = this.reduced ? 0 : Math.sin(time / 160) * 2.5;
    const reach = (HOME_PIN_CSS / 2 + 7 + nudge) * k;
    this.homePin.setVisible(true).setPosition(pin.x, pin.y).setScale((HOME_PIN_CSS * k) / HOME_PIN_PX);
    this.homePinArrow
      .setVisible(true)
      .setPosition(pin.x + Math.cos(pin.angle) * reach, pin.y + Math.sin(pin.angle) * reach)
      .setRotation(pin.angle)
      .setScale((20 * k) / 22);
  }

  /** Shows `progress` of a building bridge, growing from the builder's end. */
  private cropBridge(view: BridgeView, progress: number): void {
    const [s0, s1] = view.art.span;
    const shown = (s1 - s0) * progress;
    for (const img of [view.deck, view.rail]) {
      if (!img) continue;
      img.setAlpha(1);
      const w = img.width;
      const h = img.height;
      if (view.box.horizontal) {
        if (view.fromEnd) img.setCrop(s1 - shown, 0, w - (s1 - shown), h);
        else img.setCrop(0, 0, s0 + shown, h);
      } else if (view.fromEnd) img.setCrop(0, s1 - shown, w, h - (s1 - shown));
      else img.setCrop(0, 0, w, s0 + shown);
    }
  }

  // ---------------------------------------------------------------- effects

  private spawn(
    key: string,
    x: number,
    y: number,
    vx: number,
    vy: number,
    life: number,
    scale0 = 1,
    scale1 = 0.4,
    gravity = 0,
    alpha = 1
  ): void {
    let particle = this.particles.find((p) => !p.img.visible);
    if (!particle) {
      if (this.particles.length >= 80) return;
      particle = { img: this.add.image(0, 0, key).setDepth(D.fx), vx: 0, vy: 0, life: 1, age: 0, spin: 0, scale0: 1, scale1: 1, gravity: 0 };
      this.particles.push(particle);
    }
    particle.img.setTexture(key).setPosition(x, y).setVisible(true).setAlpha(alpha).setScale(scale0).setRotation(0);
    const spin = key === 'bb-ring' || key === 'bb-puff' ? 0 : (Math.random() - 0.5) * 8;
    Object.assign(particle, { vx, vy, life, age: 0, spin, scale0, scale1, gravity });
  }

  private burst(key: string, x: number, y: number, count: number, speed: number, life: number, scale = 1): void {
    for (let i = 0; i < count; i += 1) {
      const a = Math.random() * Math.PI * 2;
      const s = speed * (0.5 + Math.random() * 0.6);
      this.spawn(key, x, y, Math.cos(a) * s, Math.sin(a) * s - speed * 0.4, life * (0.7 + Math.random() * 0.5), scale, scale * 0.3, speed * 1.2);
    }
  }

  private fly(from: { x: number; y: number }, to: { x: number; y: number }, delay: number): void {
    const img = this.add
      .image(from.x, from.y, 'bb-log')
      .setDepth(D.fx)
      .setScale(S.trainLog / LOG.res);
    this.flyers.push({ img, from, to, delay, age: 0, dur: 300 });
  }

  private label(text: string, x: number, y: number, life: number, size = 34): void {
    const obj = this.add
      .text(x, y, text, { ...LABEL_STYLE, fontSize: `${size}px` })
      .setOrigin(0.5, 1)
      .setDepth(D.label);
    // Keep it inside what the camera shows (the world, when following), shrinking a label wider than that.
    const view = this.follow.state.view;
    const left = Math.max(0, view.x);
    const right = Math.min(WORLD_PX, view.x + view.width);
    const top = Math.max(0, view.y);
    const scale = Math.min(1, (right - left - 24) / obj.width);
    obj.setScale(scale);
    const half = (obj.width * scale) / 2;
    const clampedX = Math.min(right - half - 8, Math.max(left + half + 8, x));
    obj.setX(clampedX);
    this.labels.push({ text: obj, age: 0, life, x: clampedX, y: Math.max(top + obj.height * scale + 8, y) });
  }

  private stepEffects(delta: number): void {
    const dt = delta / 1000;
    for (const p of this.particles) {
      if (!p.img.visible) continue;
      p.age += delta;
      if (p.age >= p.life) {
        p.img.setVisible(false);
        continue;
      }
      const t = p.age / p.life;
      p.vy += p.gravity * dt;
      p.img
        .setPosition(p.img.x + p.vx * dt, p.img.y + p.vy * dt)
        .setRotation(p.img.rotation + p.spin * dt)
        .setScale(p.scale0 + (p.scale1 - p.scale0) * t)
        .setAlpha(Math.min(p.img.alpha, 1 - t * t));
    }
    for (let i = this.flyers.length - 1; i >= 0; i -= 1) {
      const f = this.flyers[i]!;
      f.age += delta;
      const t = Math.min(1, Math.max(0, (f.age - f.delay) / f.dur));
      const e = t * t * (3 - 2 * t);
      f.img
        .setPosition(f.from.x + (f.to.x - f.from.x) * e, f.from.y + (f.to.y - f.from.y) * e - Math.sin(t * Math.PI) * 40)
        .setScale((S.trainLog / LOG.res) * (1 - 0.5 * t))
        .setAlpha(1 - Math.max(0, t - 0.7) / 0.3);
      if (t >= 1) {
        f.img.destroy();
        this.flyers.splice(i, 1);
      }
    }
    for (let i = this.labels.length - 1; i >= 0; i -= 1) {
      const l = this.labels[i]!;
      l.age += delta;
      const t = l.age / l.life;
      const rise = this.reduced ? 0 : 30 * Math.min(1, t * 1.5);
      l.text.setPosition(l.x, l.y - rise).setAlpha(t < 0.75 ? 1 : 1 - (t - 0.75) / 0.25);
      if (t >= 1) {
        l.text.destroy();
        this.labels.splice(i, 1);
      }
    }
  }
}
