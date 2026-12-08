import * as Phaser from 'phaser';
import { IDLE_DIRECTION } from '../../shared/contracts/api.ts';
import type { GameEvent } from '../../shared/contracts/engine.ts';
import type { BridgeSpec } from '../../shared/contracts/manifest.ts';
import { Tile } from '../../shared/contracts/rules.ts';
import { buildTarget } from '../../shared/game/index.ts';
import { sfx } from './audio.ts';
import { leanRendering } from './render-policy.ts';
import { setDepthIfChanged } from './depth.ts';
import {
  BEAVER,
  BEAVER_POSE,
  BORDER_TINT,
  BEAVER_TAIL,
  beaverFrame,
  bridgeBox,
  canvas,
  facingAngle,
  growFromEnd,
  inRect,
  layoutProps,
  LODGE,
  lodgeBase,
  LOG,
  projectPoint,
  ripplePoints,
  ROPE,
  STAKE,
  TILE_PX,
  unitsToPx,
  uprightAngle,
  viewOf,
  WORLD_PX,
  type BridgeArt,
  type PropSprite,
} from './art.ts';
import { LODGE_SCALE, releaseTerrainCpu, sceneArt, type SceneArt } from './art/prepaint.ts';
import { edgePin, FollowCamera, introProgress, type CameraView } from './camera.ts';
import { HOME_PIN_CSS, HOME_PIN_PX, paintHomePin } from './guide.ts';
import { RETURN_HOME_MS } from './hud.ts';
import type { MiniMap } from './minimap.ts';
import { ease, easeOutBack, PoseSmoother, Spring } from './motion.ts';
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
 *
 * Motion and light: the beaver is drawn at its interpolated position and
 * glides over any correction (a live rollback) instead of snapping; it
 * stretches a little as it sets off and settles as it stops. Shadows answer
 * height (a log lifted into the train, one flying home, a floating cost
 * badge), logs and the beaver sit on tight contact shadows, trees sway, the
 * lodge door glows, cloud shadows drift over the valley and motes of pollen
 * float above it with a touch of parallax. Changes of state ease instead of
 * snapping. Reduced motion holds all of it still.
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

type Flyer = {
  img: Phaser.GameObjects.Image;
  shadow: Phaser.GameObjects.Image;
  from: { x: number; y: number };
  to: { x: number; y: number };
  delay: number;
  age: number;
  dur: number;
};

type Label = { img: Phaser.GameObjects.Image; active: boolean; age: number; life: number; x: number; y: number; scale: number };
type LabelArt = { key: string; width: number; height: number };

/** A cloud shadow drifting over the world, and a mote of pollen floating above it. */
type Drift = { img: Phaser.GameObjects.Image; x: number; y: number; vx: number; vy: number; phase: number };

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
  /** The badge's shadow on the ground below it (smaller and fainter as it floats up). */
  badgeShadow: Phaser.GameObjects.Image;
  /** Eased presentation state: badge scale and presence (0..1), ghost deck and outline alpha. */
  badgeScale: number;
  badgeShown: number;
  ghost: number;
  outlineAlpha: number;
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
  /** Idle sway phase (trees sway, the lodge stands still). */
  phase: number;
  sway: boolean;
};

/** A log: its image, its soft shadow and (on the ground) a tight contact shadow. */
type Carried = { img: Phaser.GameObjects.Image; shadow?: Phaser.GameObjects.Image | undefined; ao?: Phaser.GameObjects.Image | undefined };

/** Cloud shadows over the valley and motes of pollen above it. */
const CLOUDS = 2;
const MOTES = 10;
/** Motes sit above the world: they slide this much faster than the ground as the camera pans. */
const MOTE_PARALLAX = 1.3;

const mix = (a: number, b: number, t: number): number => {
  const ch = (shift: number): number => Math.round(((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
};

const wrap = (value: number, size: number): number => ((value % size) + size) % size;

export type SceneOptions = {
  reducedMotion: () => boolean;
  /** Device px per CSS px of the canvas (defaults to 1). */
  pixelRatio?: () => number;
  /** CSS viewport is independent of the adaptive backing resolution. */
  viewport?: () => { width: number; height: number };
  quality?: () => import('./quality.ts').RenderQuality;
  onFrame?: (now: number) => void;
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
  private readonly ropeEdges: Phaser.GameObjects.Image[] = [];
  private readonly ropeCores: Phaser.GameObjects.Image[] = [];
  private yLayer!: Phaser.GameObjects.Layer;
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
  /** The beaver as drawn: on its interpolated pose, gliding over corrections (world units). */
  private smooth!: PoseSmoother;
  /** Squash (below 0) and stretch (above 0), kicked as the beaver sets off, stops, picks up and builds. */
  private readonly squash = new Spring(300, 15);
  private wasWalking = false;
  private gaitFor = 0;
  private beaverAO!: Phaser.GameObjects.Image;
  private doorGlow?: Phaser.GameObjects.Image;
  private doorPool?: Phaser.GameObjects.Image;
  private clouds: Drift[] = [];
  private motes: Drift[] = [];
  /** Eased 0..1: the lodge ring warming while carrying, and turning urgent in the final seconds. */
  private ringWarm = 0;
  private ringUrgent = 0;
  private ringKey = '';
  /** 0..1 since the home arrow or the edge pin appeared (they ease in). */
  private arrowFade = 0;
  private pinFade = 0;
  private playerRecoil = { x: 0, y: 0 };
  private playerFlashMs = 0;
  private playerCooldown = 0;
  private prevEnginePos: { x: number; y: number; tick: number } | null = null;
  private wallBumpAt = 0;
  private wallSlideAt = 0;
  private lastFrameAt: number | null = null;
  private readonly lean = leanRendering();
  private readonly staticProps: Phaser.GameObjects.Image[] = [];
  private readonly labelCache = new Map<string, LabelArt>();
  private groundPresent = new Set<string>();
  private wasWallBlocked = false;
  private playerTinted = false;
  private wasHighQuality = true;
  private lastCullKey = '';
  private playerRender = { x: 0, y: 0, view: 0, pose: 0, scaleX: 1, scaleY: 1, alpha: 1, tinted: false, depth: 10, resolution: 2 };

  constructor(runtime: SceneRuntime, options: SceneOptions) {
    super({ key: 'river' });
    this.runtime = runtime;
    this.options = options;
  }

  private get reduced(): boolean {
    return this.options.reducedMotion();
  }

  renderQuality(): import('./quality.ts').RenderQuality {
    return this.options.quality?.() ?? 'high';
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
      const img = this.yLayer.add(
        this.add
          .image(x, y, key)
          .setOrigin(sprite.ox / w, sprite.oy / h)
          .setScale(scale / sprite.res)
          .setDepth(sortedDepth(y))
      ) as Phaser.GameObjects.Image;
      this.staticProps.push(img);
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
    for (const [name, pieceCanvas] of Object.entries(art.pieces)) {
      if (name === 'caustic-0' || name === 'caustic-1') continue;
      if (!this.lean || ['log', 'shadow', 'stake', 'arrow', 'rope-edge', 'rope-core'].includes(name)) add(`bb-${name}`, pieceCanvas);
    }
    if (!this.textures.exists('bb-beaver')) {
      const atlas = this.runtime.playerAtlas?.(art.beaver) ?? art.beaver;
      const texture = this.textures.addCanvas('bb-beaver', atlas.canvas);
      for (const f of atlas.frames) texture?.add(f.name, 0, f.x, f.y, f.w, f.h);
    }

    this.cameras.main.setBackgroundColor('#3f6b35');
    this.add.image(0, 0, 'bb-terrain').setOrigin(0, 0).setDisplaySize(WORLD_PX, WORLD_PX).setDepth(D.ground);
    this.yLayer = this.add.layer().setDepth(D.sorted);

    // Caustic light over all water tiles: two pre-composited normal-blended layers cross-fading in phase.
    if (!this.lean && art.causticLayers) {
      add('bb-caustic-layer-0', art.causticLayers[0]);
      add('bb-caustic-layer-1', art.causticLayers[1]);
      const make = (key: string): Phaser.GameObjects.Image =>
        this.add.image(0, 0, key).setOrigin(0, 0).setDisplaySize(WORLD_PX, WORLD_PX).setDepth(D.caustics).setAlpha(0);
      this.caustics = [{ a: make('bb-caustic-layer-0'), b: make('bb-caustic-layer-1'), phase: 0 }];
    } else {
      this.caustics = [];
    }
    this.ripples = (this.lean ? [] : ripplePoints(manifest)).map((p) => ({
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
      if (p.kind !== 'rock' && !p.border) this.talls.push({ img, y: p.y, box, alpha: 1, phase: p.x * 0.013 + p.y * 0.0071, sway: true });
    }

    this.lodgePx = { x: unitsToPx(manifest.lodge.positionX), y: unitsToPx(manifest.lodge.positionY) };
    this.ring = this.add.graphics().setDepth(D.ring);
    // The lodge sits behind its bank ring: the door opens onto the deposit yard.
    const lodge = this.propTexture('bb-lodge', kit.lodge)(base.x, base.y, S.lodge);
    this.lodge = lodge.img;
    this.lodgeTall = { img: lodge.img, y: base.y, box: lodge.box, alpha: 1, phase: 0, sway: false };
    this.talls.push(this.lodgeTall);
    // The door's warm light, and its glow on the yard in front of it.
    if (!this.lean) {
      this.doorPool = this.add
        .image(base.x, base.y + 10, 'bb-glow')
        .setDepth(D.ring - 0.1)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setScale(1.5 * S.lodge, 0.55 * S.lodge)
        .setAlpha(0.2);
      this.doorGlow = this.yLayer.add(
        this.add
          .image(base.x, base.y - 13 * S.lodge, 'bb-glow')
          .setDepth(sortedDepth(base.y) + 0.0002)
          .setBlendMode(Phaser.BlendModes.ADD)
          .setScale(0.62 * S.lodge, 0.7 * S.lodge)
          .setAlpha(0.5)
      ) as Phaser.GameObjects.Image;
    }

    for (const log of manifest.logs) {
      const x = unitsToPx(log.positionX);
      const y = unitsToPx(log.positionY);
      const angle = ((log.id.charCodeAt(log.id.length - 1) * 37) % 60) - 30;
      const shadow = this.lean ? undefined : this.add
        .image(x + 3, y + 5, 'bb-shadow')
        .setAngle(angle)
        .setScale(0.62 * S.log, 0.42 * S.log)
        .setDepth(D.shadows);
      // A tight, darker contact shadow where the log meets the grass.
      const ao = this.lean ? undefined : this.add
        .image(x + 2, y + 7, 'bb-shadow')
        .setAngle(angle)
        .setScale(0.66 * S.log, 0.24 * S.log)
        .setDepth(D.shadows + 0.1)
        .setAlpha(0.8);
      const img = this.yLayer.add(
        this.add
          .image(x, y, 'bb-log')
          .setAngle(angle)
          .setScale(S.log / LOG.res)
          .setDepth(sortedDepth(y))
      ) as Phaser.GameObjects.Image;
      this.logs.set(log.id, { img, shadow, ao });
    }

    for (let i = 0; i < this.runtime.driver.game.context.rules.carryLimit; i += 1) {
      this.train.push({
        img: this.yLayer.add(
          this.add
            .image(0, 0, 'bb-log')
            .setVisible(false)
            .setScale(S.trainLog / LOG.res)
        ) as Phaser.GameObjects.Image,
        shadow: this.add
          .image(0, 0, 'bb-shadow')
          .setVisible(false)
          .setScale(0.55 * S.trainLog, 0.4 * S.trainLog)
          .setDepth(D.shadows),
      });
    }
    const start = this.runtime.driver.pose(1);
    this.path.reset(start.x, start.y);
    this.lastPose = { x: unitsToPx(start.x), y: unitsToPx(start.y) };
    this.angle = facingAngle(this.runtime.driver.game.state.facing);
    this.smooth = new PoseSmoother({ maxSpeed: this.runtime.driver.game.context.rules.speedPerTick * 30, snap: 3 * 1024 });
    this.beaverShadow = this.add.image(this.lastPose.x, this.lastPose.y, 'bb-shadow').setDepth(D.shadows).setAlpha(0.95);
    this.beaverAO = this.add
      .image(this.lastPose.x, this.lastPose.y, 'bb-shadow')
      .setDepth(D.shadows + 0.1)
      .setAlpha(0.75);
    this.beaver = this.yLayer.add(
      this.add
        .image(this.lastPose.x, this.lastPose.y, 'bb-beaver', beaverFrame(viewOf(this.angle), BEAVER_POSE.idle))
        .setOrigin(BEAVER.ox / BEAVER.w, BEAVER.oy / BEAVER.h)
        .setScale(S.beaver / this.art.beaver.resolution)
    ) as Phaser.GameObjects.Image;
    this.arrow = this.add.image(0, 0, 'bb-arrow').setDepth(D.arrow).setVisible(false);
    if (!this.textures.exists('bb-home-pin')) add('bb-home-pin', paintHomePin());
    this.homePin = this.add.image(0, 0, 'bb-home-pin').setDepth(D.arrow).setVisible(false);
    this.homePinArrow = this.add.image(0, 0, 'bb-arrow').setDepth(D.arrow).setVisible(false);

    // Cloud shadows drift across the whole valley (over the trees and the beaver alike);
    // motes of pollen float in the low sun above it.
    const rand = (n: number): number => {
      const v = Math.sin(n * 127.1 + manifest.seed * 0.137) * 43758.5453;
      return v - Math.floor(v);
    };
    this.clouds = Array.from({ length: this.lean ? 0 : CLOUDS }, (_, i) => {
      const scale = 4.6 + rand(i + 1) * 2;
      return {
        img: this.add
          .image(0, 0, 'bb-cloud')
          .setDepth(D.sorted + 1.5)
          .setScale(scale, scale * 0.9)
          .setAlpha(0.3),
        x: rand(i + 11) * WORLD_PX,
        y: rand(i + 21) * WORLD_PX,
        vx: 7 + rand(i + 31) * 4,
        vy: 2 + rand(i + 41) * 2,
        phase: 0,
      };
    });
    this.motes = Array.from({ length: this.lean ? 0 : MOTES }, (_, i) => ({
      img: this.add
        .image(0, 0, 'bb-mote')
        .setDepth(D.fx - 1)
        .setAlpha(0)
        .setVisible(false),
      x: rand(i + 51) * WORLD_PX,
      y: rand(i + 71) * WORLD_PX,
      vx: (rand(i + 91) - 0.3) * 9,
      vy: -3 - rand(i + 111) * 6,
      phase: rand(i + 131) * Math.PI * 2,
    }));

    this.follow = new FollowCamera({ world: { width: WORLD_PX, height: WORLD_PX }, tileWorldPx: TILE_PX, reducedMotion: () => this.reduced });
    this.fit();
    this.scale.on('resize', () => this.fit());
    this.runtime.extension?.create(this, {
      sortedDepth,
      depth: D,
      scale: S,
      reducedMotion: () => this.reduced,
      quality: () => this.renderQuality(),
      pixelRatio: () => this.options.pixelRatio?.() ?? 1,
      player: () => this.lastPose,
      playerRenderState: () => this.playerRender,
      setPlayerRecoil: (x, y) => {
        this.playerRecoil = { x, y };
      },
      kickPlayer: (squash, shakeMs = 0, shakeIntensity = 0.003, flashMs = 0) => {
        if (!this.reduced) {
          this.squash.kick(squash);
          if (shakeMs > 0) this.cameras.main.shake(shakeMs, shakeIntensity);
        }
        if (flashMs > 0) this.playerFlashMs = Math.max(this.playerFlashMs, flashMs);
      },
      setPlayerCooldown: (fraction) => {
        this.playerCooldown = Math.max(0, Math.min(1, fraction));
      },
      burstAt: (key, x, y, count, speed, life, scale = 1) => {
        if (key === 'bb-ring') {
          for (let i = 0; i < count; i += 1) this.spawn('bb-ring', x, y, 0, 0, life, scale * 0.5, scale * 1.9, 0, 0.85);
          return;
        }
        this.burst(key, x, y, this.reduced ? Math.min(1, count) : count, speed, life, scale);
      },
      floatingLabel: (text, x, y, life = 1100, size = 34) => {
        this.label(text, x, y, life, size);
      },
      addSorted: (obj) => {
        this.yLayer.add(obj);
      },
    });
    releaseTerrainCpu();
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
    this.css = this.options.viewport?.() ?? { width: this.scale.width / ratio, height: this.scale.height / ratio };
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
      rail = this.yLayer.add(
        this.add
          .image(left, top, `${key}-rail`)
          .setOrigin(0, 0)
          .setDepth(sortedDepth(box.y + box.h - 8))
          .setAlpha(0)
      ) as Phaser.GameObjects.Image;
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
    // The badge floats: its shadow lies on the ground below it.
    const badgeShadow = this.add
      .image(badgeX + 3, badgeY + 30, 'bb-shadow')
      .setDepth(D.shadows)
      .setScale(0.6, 0.32)
      .setAlpha(0.42);
    const stakes = spec.anchors.map((anchor) => {
      const x = unitsToPx(anchor.positionX);
      const y = unitsToPx(anchor.positionY);
      return this.yLayer.add(
        this.add
          .image(x, y, 'bb-stake')
          .setOrigin(STAKE.ox / STAKE.w, STAKE.oy / STAKE.h)
          .setScale(S.stake / STAKE.res)
          // A beaver standing at its anchor to build stays in front of the stake.
          .setDepth(sortedDepth(y - TILE_PX * 0.4))
      ) as Phaser.GameObjects.Image;
    });
    return {
      spec,
      box,
      art,
      deck,
      rail,
      outline,
      badge,
      badgeY,
      badgeShadow,
      badgeScale: S.badge,
      badgeShown: 1,
      ghost: 0,
      outlineAlpha: 0.75,
      stakes,
      dustAt: 0,
      fromEnd: false,
    };
  }

  // ---------------------------------------------------------------- frame

  override update(time: number, delta: number): void {
    const now = performance.now();
    // Phaser's capped loop delta includes a fractional accumulator remainder.
    // Visual easing uses elapsed time since the actual last rendered frame.
    const elapsed = this.lastFrameAt === null ? delta : Math.min(100, now - this.lastFrameAt);
    this.lastFrameAt = now;
    this.options.onFrame?.(now);
    const result = this.runtime.frame(this.runtime.session.clock.now());
    for (const event of result.events) this.onEvent(event, time);
    this.draw(result.alpha, time, elapsed);
    this.runtime.extension?.draw(result.alpha, time, elapsed);
  }

  private trainPositions(): { x: number; y: number }[] {
    return this.lastTrain;
  }

  private onEvent(event: GameEvent, time: number): void {
    const few = this.reduced;
    switch (event.type) {
      case 'pickup': {
        const log = this.logs.get(event.logId);
        if (!few) this.squash.kick(-1.1);
        if (log) {
          log.img.setVisible(false);
          log.shadow?.setVisible(false);
          log.ao?.setVisible(false);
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
        if (!few) this.squash.kick(1.3);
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
        // Said once, by the toast over the field (an icon and two words), not again in the world.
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
    // Interpolated between ticks; a live rollback correction glides instead of snapping.
    const pose = this.smooth.update(driver.pose(alpha), delta, reduced);
    const px = { x: unitsToPx(pose.x), y: unitsToPx(pose.y) };

    // Events processed while the page was hidden never reach the scene, so
    // the world logs are reconciled with the engine whenever their count changes.
    const minimap = this.options.minimap ?? null;
    // In a live match logs can also move (a bump scatters them), signalled by logsVersion.
    const logsVersion = this.runtime.logsVersion?.() ?? state.worldLogs.length;
    if (logsVersion !== this.worldLogCount) {
      this.worldLogCount = logsVersion;
      this.lastCullKey = '';
      const present = new Set(state.worldLogs);
      this.groundPresent = present;
      for (const [id, log] of this.logs) {
        log.img.setVisible(present.has(id));
        log.shadow?.setVisible(present.has(id));
        log.ao?.setVisible(present.has(id));
        const at = present.has(id) ? this.runtime.logAt?.(id) : null;
        if (at) {
          const x = unitsToPx(at.x);
          const y = unitsToPx(at.y);
          setDepthIfChanged(log.img.setPosition(x, y), sortedDepth(y));
          log.shadow?.setPosition(x + 3, y + 5);
          log.ao?.setPosition(x + 2, y + 7);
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

    // Beaver: turn smoothly through the eight drawn facings toward live steering or the engine's facing.
    const liveDir = this.runtime.liveDirection?.() ?? IDLE_DIRECTION;
    const turning = liveDir !== IDLE_DIRECTION;
    const target = facingAngle(turning ? liveDir : state.facing);
    let diff = target - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    this.angle += reduced ? diff : diff * Math.min(1, delta / (turning ? 35 : 70));
    const view = viewOf(this.angle);
    const moved = Math.hypot(px.x - this.lastPose.x, px.y - this.lastPose.y);
    this.walk += moved;
    const walking = moved > 0.01;
    const constructing = state.construction !== null;
    let pose8: number = BEAVER_POSE.idle;
    let breathe = 0;
    let up = 0;
    if (constructing) {
      pose8 = reduced ? BEAVER_POSE.build[0] : BEAVER_POSE.build[Math.floor(time / 120) % 2]!;
    } else if (walking) {
      const step = Math.floor(this.walk / STRIDE_PX);
      // Reduced motion keeps the legs stepping but drops the bob (contact poses only).
      pose8 = reduced ? (step % 2 === 0 ? 1 : 3) : BEAVER_POSE.walk[step % 4]!;
      // The passing frames ride highest: the shadow tightens a little under them.
      up = reduced ? 0 : step % 2 === 0 ? 1 : 0;
    } else if (!reduced) {
      breathe = Math.sin(time / 520) * 0.018;
    }
    // Stretch as it sets off, settle as it stops (a spring, so it rebounds once). A change
    // of gait counts once it has lasted a few frames, so sliding along a bank never jitters.
    if (walking === this.wasWalking) this.gaitFor = 0;
    else if ((this.gaitFor += delta) > 60) {
      this.wasWalking = walking;
      this.gaitFor = 0;
      if (!reduced && !constructing && Math.abs(this.squash.value) < 0.03) this.squash.kick(walking ? 1.2 : -1.4);
    }
    const sq = reduced ? 0 : this.squash.step(delta);
    const drawX = px.x + this.playerRecoil.x;
    const drawY = px.y + this.playerRecoil.y;
    const k = S.beaver / this.art.beaver.resolution;
    const tinted = this.playerFlashMs > 0;
    if (tinted) this.playerFlashMs = Math.max(0, this.playerFlashMs - delta);
    if (tinted !== this.playerTinted) {
      this.playerTinted = tinted;
      if (tinted) this.beaver.setTint(0xffdf85);
      else this.beaver.clearTint();
    }
    const cooldownAlpha = this.playerCooldown > 0 ? (reduced ? 0.78 : 0.68 + 0.32 * Math.sin(time / 45)) : 1;
    const scaleX = k * (1 - breathe * 0.5 - sq * 0.55);
    const scaleY = k * (1 + breathe + sq);
    const bodyDepth = sortedDepth(drawY) + 0.001;
    this.beaver
      .setFrame(beaverFrame(view, pose8))
      .setPosition(drawX, drawY)
      .setScale(scaleX, scaleY)
      .setAlpha(cooldownAlpha);
    setDepthIfChanged(this.beaver, bodyDepth);
    this.playerRender.x = drawX;
    this.playerRender.y = drawY;
    this.playerRender.view = view;
    this.playerRender.pose = pose8;
    this.playerRender.scaleX = scaleX;
    this.playerRender.scaleY = scaleY;
    this.playerRender.alpha = cooldownAlpha;
    this.playerRender.tinted = tinted;
    this.playerRender.depth = bodyDepth;
    this.playerRender.resolution = this.art.beaver.resolution;
    // Its shadow: long when side-on, short and deep when facing up or down the screen;
    // smaller as the body rises (a stretch or a passing stride), wider as it squashes.
    const side = Math.abs(Math.cos(this.angle));
    const rise = 1 - sq * 1.1 - up * 0.04;
    this.beaverShadow.setPosition(drawX + 4, drawY + 3).setScale((0.8 + 0.6 * side) * rise, (1.25 - 0.25 * side) * rise);
    this.beaverAO.setPosition(drawX + 2, drawY + 4).setScale((0.5 + 0.3 * side) * rise, 0.42 * rise);
    this.stepTerrainCollisionFeedback(time, px);
    this.lastPose = px;

    // Camera: the full view on big fields; on small ones it follows the beaver (D-039).
    const intro = this.intro();
    const cam = this.follow.update(px, delta, intro);
    this.applyCamera(cam);
    if (this.lean) {
      const vx = Math.round(cam.view.x / 16);
      const vy = Math.round(cam.view.y / 16);
      const vw = Math.round(cam.view.width / 16);
      const vh = Math.round(cam.view.height / 16);
      const cullKey = `${vx},${vy},${vw},${vh}`;
      if (cullKey !== this.lastCullKey) {
        this.lastCullKey = cullKey;
        const pad = 16;
        const visible = (img: Phaser.GameObjects.Image): boolean =>
          img.x + img.displayWidth >= cam.view.x - pad &&
          img.x - img.displayWidth <= cam.view.x + cam.view.width + pad &&
          img.y + img.displayHeight >= cam.view.y - pad &&
          img.y - img.displayHeight <= cam.view.y + cam.view.height + pad;
        for (const img of this.staticProps) img.setVisible(visible(img));
        for (const [id, log] of this.logs) log.img.setVisible(this.groundPresent.has(id) && visible(log.img));
      }
    }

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
        log.shadow?.setVisible(false);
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
      setDepthIfChanged(
        log.img
          .setVisible(true)
          .setPosition(x, y - lift)
          .setRotation(rotation),
        sortedDepth(y)
      );
      // The shadow stays on the ground: smaller and fainter the higher the log rides.
      const high = Math.min(1, lift / 24);
      log.shadow?.setVisible(true)
        .setPosition(x + 3 + lift * 0.15, y + 4)
        .setRotation(rotation)
        .setScale(0.55 * S.trainLog * (1 - 0.3 * high), 0.4 * S.trainLog * (1 - 0.3 * high))
        .setAlpha(1 - Math.min(0.5, lift / 30));
      ropePoints.push({ x, y: y - lift - 1 });
      positions.push({ x, y });
    });
    let segCount = 0;
    if (positions.length > 0) {
      const sag = reduced ? 3 : 3 + Math.sin(time / 300) * 0.8;
      const segments = this.renderQuality() === 'low' ? 1 : 3;
      for (let i = 1; i < ropePoints.length; i += 1) {
        const pts = ropeSag(ropePoints[i - 1]!, ropePoints[i]!, sag, segments);
        for (let j = 1; j < pts.length; j += 1) {
          const a = pts[j - 1]!;
          const b = pts[j]!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy);
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          const angle = Math.atan2(dy, dx);
          const w = Math.max(4, len + 5.5);
          let edge = this.ropeEdges[segCount];
          let core = this.ropeCores[segCount];
          if (!edge || !core) {
            edge = this.add.image(0, 0, 'bb-rope-edge').setDepth(D.rope).setAlpha(0.9);
            core = this.add.image(0, 0, 'bb-rope-core').setDepth(D.rope + 0.0005);
            this.ropeEdges.push(edge);
            this.ropeCores.push(core);
          }
          edge.setVisible(true).setPosition(mx, my).setRotation(angle).setDisplaySize(w, ROPE.h);
          core.setVisible(true).setPosition(mx, my).setRotation(angle).setDisplaySize(w, ROPE.h);
          segCount += 1;
        }
      }
    }
    for (let i = segCount; i < this.ropeEdges.length; i += 1) {
      this.ropeEdges[i]!.setVisible(false);
      this.ropeCores[i]!.setVisible(false);
    }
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
        this.popBadge(view, false, delta, time);
      } else if (status === 'BUILDING') {
        const left = this.runtime.bridgeTicksLeft?.(view.spec.id) ?? state.construction?.ticksLeft ?? 0;
        const total = driver.game.context.rules.buildTicks;
        const progress = Math.min(1, (total - left + alpha) / total);
        this.cropBridge(view, progress);
        view.outlineAlpha = reduced ? 0.6 : ease(view.outlineAlpha, 0.6, delta, 120);
        view.outline.setVisible(true).setAlpha(view.outlineAlpha);
        this.popBadge(view, false, delta, time);
        if (!reduced && time - view.dustAt > 110) {
          view.dustAt = time;
          const t = view.fromEnd ? 1 - progress : progress;
          const x = view.box.horizontal ? view.box.x + view.box.w * t : view.box.x + view.box.w / 2;
          const y = view.box.horizontal ? view.box.y + view.box.h / 2 : view.box.y + view.box.h * t;
          this.burst('bb-chip', x, y, 2, 70, 360);
        }
      } else {
        const pulse = reduced ? 0.5 : 0.38 + Math.sin(time / 260) * 0.14;
        // The ghost deck fades in when the beaver can build here, and out when it leaves.
        view.ghost = reduced ? (targeted ? 1 : 0) : ease(view.ghost, targeted ? 1 : 0, delta, 110);
        view.deck.setAlpha(pulse * view.ghost).setCrop();
        view.rail?.setAlpha(pulse * view.ghost).setCrop();
        view.outlineAlpha = reduced ? (targeted ? 1 : 0.75) : ease(view.outlineAlpha, targeted ? 1 : 0.75, delta, 110);
        view.outline.setVisible(true).setAlpha(view.outlineAlpha);
        this.popBadge(view, true, delta, time, targeted);
      }
    }

    // Lodge ring: brighter while carrying, urgent near the end.
    const timeLeft = driver.timeLeftMs(this.runtime.session.clock.now());
    const homeward = carried.length > 0 && timeLeft > 0 && timeLeft <= RETURN_HOME_MS;
    const ringRadius = unitsToPx(driver.game.context.manifest.lodge.bankRadius);
    // The ring warms while carrying and turns gold in the final seconds, easing between states.
    const carrying = carried.length > 0;
    this.ringWarm = reduced ? (carrying ? 1 : 0) : ease(this.ringWarm, carrying ? 1 : 0, delta, 160);
    this.ringUrgent = reduced ? (homeward ? 1 : 0) : ease(this.ringUrgent, homeward ? 1 : 0, delta, 160);
    const ringAlpha = reduced ? (carrying ? 0.95 : 0.45) : 0.45 + this.ringWarm * (0.15 + Math.sin(time / (homeward ? 120 : 300)) * 0.35);
    // Keep the dashed geometry cached; rotate/fade the object instead of
    // re-tessellating 22 arcs on every animation frame.
    const ringKey = `${Math.round(this.ringWarm * 20)}:${Math.round(this.ringUrgent * 20)}`;
    if (ringKey !== this.ringKey) {
      this.ringKey = ringKey;
      this.ring.clear();
      this.ring.fillStyle(0xfff6e3, 0.12 + 0.08 * this.ringWarm);
      this.ring.fillCircle(0, 0, ringRadius);
      this.ring.lineStyle(7 + 3 * this.ringUrgent, mix(0xfff6e3, 0xf6b94f, this.ringUrgent), 1);
      const dashes = 22;
      for (let i = 0; i < dashes; i++) {
        const a0 = (i / dashes) * Math.PI * 2;
        this.ring.beginPath();
        this.ring.arc(0, 0, ringRadius, a0, a0 + (Math.PI * 2) / dashes / 1.8);
        this.ring.strokePath();
      }
    }
    this.ring
      .setPosition(this.lodgePx.x, this.lodgePx.y)
      .setRotation(reduced ? 0 : time / 4000)
      .setAlpha(ringAlpha);

    // Lodge bounce after a deposit, and a little chimney smoke.
    this.lodgeBounce = Math.max(0, this.lodgeBounce - delta / 260);
    const squash = Math.sin(this.lodgeBounce * Math.PI) * 0.06;
    const lk = S.lodge / LODGE.res;
    this.lodge.setScale(lk * (1 + squash), lk * (1 - squash));
    // The door's firelight flickers a little and flares as logs come home.
    const flicker = reduced ? 0 : Math.sin(time / 140) * 0.05 + Math.sin(time / 53 + 1.3) * 0.03;
    this.doorGlow?.setAlpha(0.5 + flicker + this.lodgeBounce * 0.4);
    this.doorPool?.setAlpha(0.2 + flicker * 0.6 + this.lodgeBounce * 0.2);
    if (!reduced && this.renderQuality() === 'high' && time - this.smokeAt > 900) {
      this.smokeAt = time;
      const mouth = { x: this.lodge.x + LODGE.chimney.x * S.lodge, y: this.lodge.y + LODGE.chimney.y * S.lodge };
      this.spawn('bb-puff', mouth.x, mouth.y - 4, 6 - Math.random() * 12, -30, 2200, 0.7, 1.9, 0, 0.55);
    }

    // Tall props the beaver is behind fade so it stays readable.
    const swayNow = !reduced && this.renderQuality() === 'high';
    const body = { x: px.x, y: px.y - 14 };
    for (const tall of this.talls) {
      if (this.lean && !tall.img.visible) continue;
      // Trees sway a touch about their trunks (the lodge stands still).
      if (tall.sway && (swayNow || this.wasHighQuality)) {
        tall.img.setRotation(swayNow ? Math.sin(time / 2100 + tall.phase) * 0.014 + Math.sin(time / 830 + tall.phase * 2.3) * 0.005 : 0);
      }
      const hidden = tall.y > px.y && inRect(body, tall.box);
      const want = hidden ? (tall === this.lodgeTall ? FADED_LODGE : FADED) : 1;
      if (tall.alpha === want) continue;
      tall.alpha = reduced ? want : tall.alpha + Math.sign(want - tall.alpha) * Math.min(Math.abs(want - tall.alpha), delta / 250);
      tall.img.setAlpha(tall.alpha);
    }
    this.wasHighQuality = swayNow;

    // Home arrow in the final seconds.
    if (homeward) {
      const dx = this.lodgePx.x - px.x;
      const dy = this.lodgePx.y - px.y;
      const dist = Math.hypot(dx, dy);
      const show = dist > ringRadius;
      const a = Math.atan2(dy, dx);
      const r = 96 + (reduced ? 0 : Math.sin(time / 140) * 6);
      this.arrowFade = !show ? 0 : reduced ? 1 : Math.min(1, this.arrowFade + delta / 220);
      this.arrow.setScale(2.4 * (0.6 + 0.4 * easeOutBack(this.arrowFade))).setAlpha(Math.min(1, this.arrowFade * 1.6));
      this.arrow
        .setVisible(show)
        .setPosition(px.x + Math.cos(a) * r, px.y + Math.sin(a) * r)
        .setRotation(a);
    } else {
      this.arrowFade = 0;
      this.arrow.setVisible(false);
    }

    // Following, with the lodge out of view while carrying (or in the final
    // seconds): a home badge pinned to the view's edge, arrow pointing at it.
    this.drawHomePin(cam, intro >= 1 && !state.finished && (carried.length > 0 || homeward), time, delta);
    this.drawAir(cam, time, delta, intro);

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
      const visible = this.renderQuality() !== 'low';
      ripple.img.setVisible(visible);
      if (!visible) continue;
      if (reduced || this.renderQuality() !== 'high') {
        ripple.img.setPosition(ripple.x, ripple.y).setAlpha(0.45);
      } else {
        ripple.img
          .setPosition(ripple.x + Math.sin(time / 1100 + ripple.phase) * 5, ripple.y + Math.sin(time / 1700 + ripple.phase) * 1.5)
          .setAlpha(0.3 + (Math.sin(time / 800 + ripple.phase) + 1) * 0.22);
      }
    }
    const quality = this.renderQuality();
    for (const c of this.caustics) {
      c.a.setVisible(quality !== 'low');
      c.b.setVisible(quality === 'high');
      if (quality !== 'high') {
        if (quality === 'balanced') c.a.setAlpha(0.13);
        continue;
      }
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

  /** Cloud shadows drift over the world; motes float above it, sliding a little faster than the ground as the view pans. */
  private drawAir(cam: CameraView, time: number, delta: number, intro: number): void {
    const reduced = this.reduced;
    const quality = this.renderQuality();
    const dt = Math.min(delta, 100) / 1000;
    const margin = 500;
    for (const [i, c] of this.clouds.entries()) {
      const visible = !reduced && (quality === 'high' || (quality === 'balanced' && i < 2));
      c.img.setVisible(visible);
      if (!visible) continue;
      c.x = wrap(c.x + c.vx * dt + margin, WORLD_PX + margin * 2) - margin;
      c.y = wrap(c.y + c.vy * dt + margin, WORLD_PX + margin * 2) - margin;
      c.img.setPosition(c.x, c.y);
    }
    const v = cam.view;
    // World px per CSS px: motes keep one on-screen size whatever the zoom.
    const k = v.width / Math.max(1, this.css.width);
    const shown = reduced || quality === 'low' ? 0 : Math.max(0, Math.min(1, (intro - 0.6) / 0.4));
    const pad = 24 * k;
    for (const [i, m] of this.motes.entries()) {
      const visible = shown > 0 && (quality === 'high' || i < 5);
      m.img.setVisible(visible);
      if (!visible) continue;
      m.x += m.vx * dt + Math.sin(time / 1300 + m.phase) * 4 * dt;
      m.y += m.vy * dt;
      const sx = wrap(m.x - v.x * MOTE_PARALLAX, v.width + pad * 2) - pad;
      const sy = wrap(m.y - v.y * MOTE_PARALLAX, v.height + pad * 2) - pad;
      const twinkle = 0.5 + 0.5 * Math.sin(time / 650 + m.phase * 3);
      m.img
        .setPosition(v.x + sx, v.y + sy)
        .setScale((k * (5 + 3 * ((m.phase * 7) % 1))) / 16)
        .setAlpha(shown * (0.35 + 0.45 * twinkle));
    }
  }

  private drawHomePin(cam: CameraView, wanted: boolean, time: number, delta: number): void {
    // World px per CSS px at this zoom: the badge keeps one on-screen size.
    const k = cam.view.width / this.css.width;
    const rect = this.options.minimap?.rect ?? null;
    const avoid = rect ? { x: cam.view.x + rect.x * k, y: cam.view.y + rect.y * k, width: rect.width * k, height: rect.height * k } : null;
    // The lodge still counts as in view while about half of the house shows past the edge.
    const pin = wanted && cam.mode === 'follow' ? edgePin(cam.view, this.lodgePx, 40 * k, avoid, -TILE_PX * 0.4) : null;
    if (!pin) {
      this.pinFade = 0;
      this.homePin.setVisible(false);
      this.homePinArrow.setVisible(false);
      return;
    }
    // It pops in at the edge (and simply goes when the lodge comes back into view).
    this.pinFade = this.reduced ? 1 : Math.min(1, this.pinFade + delta / 240);
    const pop = 0.55 + 0.45 * easeOutBack(this.pinFade);
    const fade = Math.min(1, this.pinFade * 1.8);
    const nudge = this.reduced ? 0 : Math.sin(time / 160) * 2.5;
    const reach = (HOME_PIN_CSS / 2 + 7 + nudge) * k * pop;
    this.homePin
      .setVisible(true)
      .setPosition(pin.x, pin.y)
      .setScale(((HOME_PIN_CSS * k) / HOME_PIN_PX) * pop)
      .setAlpha(fade);
    this.homePinArrow
      .setVisible(true)
      .setPosition(pin.x + Math.cos(pin.angle) * reach, pin.y + Math.sin(pin.angle) * reach)
      .setRotation(pin.angle)
      .setScale(((20 * k) / 22) * pop)
      .setAlpha(fade);
  }

  /**
   * A closed bridge's cost badge: it floats (higher and livelier when it is
   * the bridge the beaver can build), grows when targeted and pops away when
   * building starts, its shadow on the ground answering its height.
   */
  private popBadge(view: BridgeView, wanted: boolean, delta: number, time: number, targeted = false): void {
    const reduced = this.reduced;
    const want = targeted ? S.badgeTarget : S.badge;
    view.badgeScale = reduced ? want : ease(view.badgeScale, want, delta, 90);
    view.badgeShown = reduced ? (wanted ? 1 : 0) : wanted ? Math.min(1, view.badgeShown + delta / 260) : Math.max(0, view.badgeShown - delta / 200);
    const shown = view.badgeShown;
    view.badge.setVisible(shown > 0.01);
    view.badgeShadow.setVisible(shown > 0.01);
    if (shown <= 0.01) return;
    const amp = targeted ? 4 : 1.6;
    const bob = reduced ? 0 : targeted ? Math.sin(time / 180) * amp : Math.sin(time / 900 + view.badgeY * 0.05) * amp;
    // 0 at the lowest point of the bob, 1 at the highest.
    const height = reduced ? 0.5 : (amp - bob) / (amp * 2);
    const pop = wanted ? easeOutBack(shown) : shown;
    view.badge.setScale(view.badgeScale * pop).setY(view.badgeY + bob).setAlpha(Math.min(1, shown * 2));
    const g = (view.badgeScale / S.badge) * (1 - 0.18 * height) * pop;
    view.badgeShadow.setScale(0.6 * g, 0.32 * g).setAlpha(0.42 * (1 - 0.35 * height) * Math.min(1, shown * 2));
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

  /** Emits subtle ripples or foliage chips/dust when colliding with or sliding against blocked terrain. */
  private stepTerrainCollisionFeedback(time: number, px: { x: number; y: number }): void {
    const game = this.runtime.driver.game;
    const { state, context } = game;
    const { rules, blocked, manifest } = context;
    if (this.prevEnginePos === null || state.tick === this.prevEnginePos.tick) {
      if (this.prevEnginePos === null) this.prevEnginePos = { x: state.playerX, y: state.playerY, tick: state.tick };
      return;
    }
    const dxActual = state.playerX - this.prevEnginePos.x;
    const dyActual = state.playerY - this.prevEnginePos.y;
    const ticks = Math.max(1, state.tick - this.prevEnginePos.tick);
    this.prevEnginePos = { x: state.playerX, y: state.playerY, tick: state.tick };

    if (state.finished || state.construction !== null || state.direction === rules.idleDirection) {
      this.wasWallBlocked = false;
      return;
    }
    const vec = rules.directions[state.direction];
    if (!vec) {
      this.wasWallBlocked = false;
      return;
    }

    const r = rules.playerRadius;
    const size = rules.tileSize;
    const side = rules.worldTiles;
    const blockedX = vec[0] !== 0 && Math.abs(dxActual) < Math.abs(vec[0]) * ticks * 0.45;
    const blockedY = vec[1] !== 0 && Math.abs(dyActual) < Math.abs(vec[1]) * ticks * 0.45;
    if (!blockedX && !blockedY) {
      this.wasWallBlocked = false;
      return;
    }

    // Identify the blocked tile ahead on the halted axis so water splatters and wood/stone puffs.
    let hitCol = Math.floor(state.playerX / size);
    let hitRow = Math.floor(state.playerY / size);
    if (blockedX) {
      hitCol = Math.floor((state.playerX + Math.sign(vec[0]) * (r + 2)) / size);
      const top = Math.floor((state.playerY - r) / size);
      const bottom = Math.floor((state.playerY + r - 1) / size);
      for (let row = top; row <= bottom; row += 1) {
        if (hitCol >= 0 && hitCol < side && row >= 0 && row < side && blocked[row * side + hitCol] === 1) {
          hitRow = row;
          break;
        }
      }
    } else {
      hitRow = Math.floor((state.playerY + Math.sign(vec[1]) * (r + 2)) / size);
      const left = Math.floor((state.playerX - r) / size);
      const right = Math.floor((state.playerX + r - 1) / size);
      for (let col = left; col <= right; col += 1) {
        if (col >= 0 && col < side && hitRow >= 0 && hitRow < side && blocked[hitRow * side + col] === 1) {
          hitCol = col;
          break;
        }
      }
    }
    const inWorld = hitCol >= 0 && hitCol < side && hitRow >= 0 && hitRow < side;
    const tile = inWorld ? manifest.world.tiles[hitRow * side + hitCol] : Tile.ROCK;
    const isWater = tile === Tile.WATER;
    const cx = px.x + (blockedX ? Math.sign(vec[0]) * 16 : 0);
    const cy = px.y + (blockedY ? Math.sign(vec[1]) * 16 : 0);
    const sliding = (blockedX && Math.abs(dyActual) > 0) || (blockedY && Math.abs(dxActual) > 0);
    const reduced = this.reduced;

    if (!this.wasWallBlocked && time - this.wallBumpAt > 360) {
      this.wallBumpAt = time;
      if (!reduced) this.squash.kick(-0.9);
      if (isWater) {
        this.spawn('bb-ring', cx, cy, 0, 0, 520, 0.45, 1.5, 0, 0.85);
        this.burst('bb-drop', cx, cy, reduced ? 1 : 4, 110, 420, 0.9);
      } else {
        this.burst('bb-puff', cx, cy, reduced ? 1 : 2, 55, 360, 0.95);
        this.burst('bb-chip', cx, cy, reduced ? 1 : 3, 95, 380, 0.85);
      }
      sfx.wallBump(isWater);
    } else if (sliding && !reduced && time - this.wallSlideAt > 180) {
      this.wallSlideAt = time;
      if (isWater) {
        this.spawn('bb-ring', cx, cy, 0, 0, 420, 0.3, 1.1, 0, 0.65);
      } else {
        this.burst('bb-puff', cx, cy, 1, 35, 300, 0.7);
      }
    }
    this.wasWallBlocked = true;
  }

  // ---------------------------------------------------------------- effects

  private spawn(key: string, x: number, y: number, vx: number, vy: number, life: number, scale0 = 1, scale1 = 0.4, gravity = 0, alpha = 1): void {
    if (this.lean) return;
    const cap = this.renderQuality() === 'low' ? 16 : this.renderQuality() === 'balanced' ? 36 : 80;
    if (this.particles.reduce((n, p) => n + Number(p.img.visible), 0) >= cap) return;
    let particle = this.particles.find((p) => !p.img.visible);
    if (!particle) {
      particle = { img: this.add.image(0, 0, key).setDepth(D.fx), vx: 0, vy: 0, life: 1, age: 0, spin: 0, scale0: 1, scale1: 1, gravity: 0 };
      this.particles.push(particle);
    }
    particle.img.setTexture(key).setPosition(x, y).setVisible(true).setAlpha(alpha).setScale(scale0).setRotation(0);
    const spin = key === 'bb-ring' || key === 'bb-puff' ? 0 : (Math.random() - 0.5) * 8;
    Object.assign(particle, { vx, vy, life, age: 0, spin, scale0, scale1, gravity });
  }

  private burst(key: string, x: number, y: number, count: number, speed: number, life: number, scale = 1): void {
    count = Math.min(count, this.renderQuality() === 'low' ? 2 : this.renderQuality() === 'balanced' ? 4 : count);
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
    const shadow = this.add.image(from.x + 3, from.y + 4, 'bb-shadow').setDepth(D.shadows).setScale(0.5 * S.trainLog, 0.36 * S.trainLog);
    this.flyers.push({ img, shadow, from, to, delay, age: 0, dur: 300 });
  }

  private labelTexture(text: string, size: number): LabelArt {
    const cacheKey = `${size}:${text}`;
    const cached = this.labelCache.get(cacheKey);
    if (cached) return cached;
    const res = 2;
    const key = `bb-label-${cacheKey}`;
    const font = `800 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    const strokeW = Math.max(4, Math.round(size * 0.22));
    const [, mctx] = canvas(1, 1);
    mctx.font = font;
    const width = Math.max(16, Math.ceil(mctx.measureText(text).width + strokeW + 8));
    const height = Math.max(24, Math.ceil(size * 1.35 + strokeW + 4));
    const [c, ctx] = canvas(width * res, height * res);
    ctx.scale(res, res);
    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    ctx.lineWidth = strokeW;
    ctx.strokeStyle = '#3a2313';
    ctx.strokeText(text, width / 2, height - strokeW / 2);
    ctx.fillStyle = '#fff6e3';
    ctx.fillText(text, width / 2, height - strokeW / 2);
    this.addCanvas(key, c);
    const entry = { key, width, height };
    this.labelCache.set(cacheKey, entry);
    return entry;
  }

  private label(text: string, x: number, y: number, life: number, size = 34): void {
    const art = this.labelTexture(text, size);
    const res = 2;
    // Keep it inside what the camera shows (the world, when following), shrinking a label wider than that.
    const view = this.follow.state.view;
    const left = Math.max(0, view.x);
    const right = Math.min(WORLD_PX, view.x + view.width);
    const top = Math.max(0, view.y);
    const scale = Math.min(1, (right - left - 24) / art.width);
    const texScale = scale / res;
    const half = (art.width * scale) / 2;
    const clampedX = Math.min(right - half - 8, Math.max(left + half + 8, x));
    const clampedY = Math.max(top + art.height * scale + 8, y);
    let slot = this.labels.find((l) => !l.active);
    if (!slot) {
      slot = {
        img: this.add.image(0, 0, art.key).setOrigin(0.5, 1).setDepth(D.label),
        active: false,
        age: 0,
        life: 1,
        x: 0,
        y: 0,
        scale: 1,
      };
      this.labels.push(slot);
    }
    slot.active = true;
    slot.age = 0;
    slot.life = life;
    slot.x = clampedX;
    slot.y = clampedY;
    slot.scale = texScale;
    slot.img
      .setTexture(art.key)
      .setVisible(true)
      .setAlpha(1)
      .setPosition(clampedX, clampedY)
      .setScale(this.reduced ? texScale : texScale * 0.55);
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
      const gx = f.from.x + (f.to.x - f.from.x) * e;
      const gy = f.from.y + (f.to.y - f.from.y) * e;
      const arc = Math.sin(t * Math.PI);
      const fade = 1 - Math.max(0, t - 0.7) / 0.3;
      f.img
        .setPosition(gx, gy - arc * 40)
        .setScale((S.trainLog / LOG.res) * (1 - 0.5 * t))
        .setAlpha(fade);
      // Its shadow runs along the ground below it, shrinking as the log arcs up.
      const g = (1 - 0.5 * t) * (1 - 0.4 * arc);
      f.shadow
        .setPosition(gx + 3 + arc * 6, gy + 4)
        .setScale(0.5 * S.trainLog * g, 0.36 * S.trainLog * g)
        .setAlpha(fade * (0.9 - 0.45 * arc));
      if (t >= 1) {
        f.img.destroy();
        f.shadow.destroy();
        this.flyers.splice(i, 1);
      }
    }
    for (const l of this.labels) {
      if (!l.active) continue;
      l.age += delta;
      const t = l.age / l.life;
      if (t >= 1) {
        l.active = false;
        l.img.setVisible(false);
        continue;
      }
      const rise = this.reduced ? 0 : 30 * Math.min(1, t * 1.5);
      // Pops in (a little past full size, then settles) rather than appearing at once.
      if (!this.reduced) l.img.setScale(l.scale * (0.55 + 0.45 * easeOutBack(Math.min(1, l.age / 280))));
      l.img.setPosition(l.x, l.y - rise).setAlpha(t < 0.75 ? 1 : 1 - (t - 0.75) / 0.25);
    }
  }
}
