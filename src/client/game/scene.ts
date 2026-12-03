import * as Phaser from 'phaser';
import type { GameEvent } from '../../shared/contracts/engine.ts';
import type { BridgeSpec } from '../../shared/contracts/manifest.ts';
import { buildTarget } from '../../shared/game/index.ts';
import {
  LODGE_SIZE,
  TILE_PX,
  WORLD_PX,
  bridgeBox,
  paintArrow,
  paintBadge,
  paintBeaver,
  paintBridgeDeck,
  paintChip,
  paintLodge,
  paintLog,
  paintPuff,
  paintRipple,
  paintSpark,
  paintStake,
  paintTerrain,
  ripplePoints,
  unitsToPx,
} from './art.ts';
import { buildFailText, RETURN_HOME_MS } from './hud.ts';
import type { GameRuntime } from './runtime.ts';
import { TrainPath, type Pose } from './train.ts';

/**
 * Renders the runtime's engine state. Everything here is presentation: it
 * reads state and events after each simulation step and never writes back.
 * The whole 24 x 24 world is always visible (same bounds on every device);
 * the camera only scales it to the square field.
 */

const D = {
  ground: 0,
  ripples: 1,
  deck: 2,
  outline: 3,
  ring: 4,
  sorted: 10,
  badge: 40,
  fx: 45,
  arrow: 46,
  label: 50,
} as const;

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
const S = { beaver: 1.6, log: 1.35, trainLog: 1.05, lodge: 1.3, stake: 1.5, badge: 1.15, badgeTarget: 1.5 } as const;

type BridgeView = {
  spec: BridgeSpec;
  box: ReturnType<typeof bridgeBox>;
  deck: Phaser.GameObjects.Image;
  deckLength: number;
  outline: Phaser.GameObjects.Graphics;
  badge: Phaser.GameObjects.Image;
  badgeY: number;
  stakes: Phaser.GameObjects.Image[];
  dustAt: number;
};

const LABEL_STYLE: Phaser.Types.GameObjects.Text.TextStyle = {
  fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  fontSize: '64px',
  fontStyle: '800',
  color: '#fff6e3',
  stroke: '#3a2313',
  strokeThickness: 14,
};

export type SceneOptions = { reducedMotion: () => boolean };

export class RiverScene extends Phaser.Scene {
  private readonly runtime: GameRuntime;
  private readonly options: SceneOptions;
  private beaver!: Phaser.GameObjects.Image;
  private rope!: Phaser.GameObjects.Graphics;
  private ring!: Phaser.GameObjects.Graphics;
  private lodge!: Phaser.GameObjects.Image;
  private arrow!: Phaser.GameObjects.Image;
  private readonly logs = new Map<string, Phaser.GameObjects.Image>();
  private readonly train: Phaser.GameObjects.Image[] = [];
  private readonly trainJoin = new Map<string, { from: { x: number; y: number }; age: number }>();
  private lastTrain: { x: number; y: number }[] = [];
  private readonly path = new TrainPath();
  private readonly bridges: BridgeView[] = [];
  private ripples: { img: Phaser.GameObjects.Image; x: number; y: number; phase: number }[] = [];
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

  constructor(runtime: GameRuntime, options: SceneOptions) {
    super({ key: 'river' });
    this.runtime = runtime;
    this.options = options;
  }

  private get reduced(): boolean {
    return this.options.reducedMotion();
  }

  // ---------------------------------------------------------------- setup

  create(): void {
    const manifest = this.runtime.session.manifest;
    const add = (key: string, canvas: HTMLCanvasElement): void => {
      if (!this.textures.exists(key)) this.textures.addCanvas(key, canvas);
    };
    add('bb-terrain', paintTerrain(manifest));
    add('bb-log', paintLog());
    add('bb-beaver-0', paintBeaver(0));
    add('bb-beaver-1', paintBeaver(1));
    add('bb-lodge', paintLodge());
    add('bb-stake', paintStake());
    add('bb-spark', paintSpark());
    add('bb-chip', paintChip());
    add('bb-puff', paintPuff());
    add('bb-ripple', paintRipple());
    add('bb-arrow', paintArrow());

    this.cameras.main.setBackgroundColor('#4a7a3c');
    this.add.image(0, 0, 'bb-terrain').setOrigin(0, 0).setDepth(D.ground);

    this.ripples = ripplePoints(manifest).map((p) => ({
      img: this.add.image(p.x, p.y, 'bb-ripple').setDepth(D.ripples).setAlpha(0.5).setScale(1.2),
      ...p,
    }));

    for (const spec of manifest.bridges) this.bridges.push(this.makeBridge(spec));

    this.lodgePx = { x: unitsToPx(manifest.lodge.positionX), y: unitsToPx(manifest.lodge.positionY) };
    this.ring = this.add.graphics().setDepth(D.ring);
    // The cabin sits behind its bank ring: the door opens onto the deposit yard.
    const lodgeY = this.lodgePx.y - TILE_PX * 0.3;
    this.lodge = this.add
      .image(this.lodgePx.x, lodgeY, 'bb-lodge')
      .setOrigin(0.5, LODGE_SIZE.anchorY / LODGE_SIZE.h)
      .setScale(S.lodge)
      .setDepth(D.sorted + lodgeY / WORLD_PX);

    for (const log of manifest.logs) {
      const x = unitsToPx(log.positionX);
      const y = unitsToPx(log.positionY);
      const angle = ((log.id.charCodeAt(log.id.length - 1) * 37) % 60) - 30;
      this.logs.set(log.id, this.add.image(x, y, 'bb-log').setAngle(angle).setScale(S.log).setDepth(D.sorted + y / WORLD_PX));
    }

    this.rope = this.add.graphics().setDepth(D.sorted - 0.5);
    for (let i = 0; i < this.runtime.driver.game.context.rules.carryLimit; i += 1) {
      this.train.push(this.add.image(0, 0, 'bb-log').setVisible(false).setScale(S.trainLog));
    }
    const start = this.runtime.driver.pose(1);
    this.path.reset(start.x, start.y);
    this.lastPose = { x: unitsToPx(start.x), y: unitsToPx(start.y) };
    this.beaver = this.add.image(this.lastPose.x, this.lastPose.y, 'bb-beaver-0').setRotation(this.angle).setScale(S.beaver);
    this.arrow = this.add.image(0, 0, 'bb-arrow').setDepth(D.arrow).setVisible(false);

    this.fit();
    this.scale.on('resize', () => this.fit());
    this.draw(1, 0, 0);
  }

  /** Scale the whole world into the (square) canvas; never changes what is visible. */
  fit(): void {
    const camera = this.cameras.main;
    const size = Math.min(this.scale.width, this.scale.height);
    camera.setZoom(size / WORLD_PX);
    camera.centerOn(WORLD_PX / 2, WORLD_PX / 2);
  }

  /** The world rectangle the camera shows (constant across resizes). */
  worldView(): { width: number; height: number } {
    const camera = this.cameras.main;
    return { width: Math.round(camera.width / camera.zoom), height: Math.round(camera.height / camera.zoom) };
  }

  private makeBridge(spec: BridgeSpec): BridgeView {
    const box = bridgeBox(spec);
    const length = box.horizontal ? box.w : box.h;
    const key = `bb-deck-${spec.id}`;
    if (!this.textures.exists(key)) this.textures.addCanvas(key, paintBridgeDeck(length));
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const deck = this.add.image(cx, cy, key).setDepth(D.deck).setAlpha(0);
    if (!box.horizontal) deck.setRotation(Math.PI / 2);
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
    if (!this.textures.exists(badgeKey)) this.textures.addCanvas(badgeKey, paintBadge(spec.cost));
    const badgeY = box.y < TILE_PX * 1.5 ? box.y + box.h + 40 : box.y - 40;
    const badge = this.add.image(cx, badgeY, badgeKey).setDepth(D.badge).setScale(S.badge);
    const stakes = spec.anchors.map((anchor) => {
      const x = unitsToPx(anchor.positionX);
      const y = unitsToPx(anchor.positionY);
      return this.add.image(x, y, 'bb-stake').setOrigin(0.5, 0.86).setScale(S.stake).setDepth(D.sorted + y / WORLD_PX);
    });
    return { spec, box, deck, deckLength: deck.width, outline, badge, badgeY, stakes, dustAt: 0 };
  }

  // ---------------------------------------------------------------- frame

  override update(time: number, delta: number): void {
    const result = this.runtime.frame(this.runtime.session.clock.now());
    for (const event of result.events) this.onEvent(event, time);
    this.draw(result.alpha, time, delta);
  }

  private trainPositions(): { x: number; y: number }[] {
    return this.lastTrain;
  }

  private onEvent(event: GameEvent, time: number): void {
    const few = this.reduced;
    switch (event.type) {
      case 'pickup': {
        const img = this.logs.get(event.logId);
        if (img) {
          img.setVisible(false);
          this.burst('bb-chip', img.x, img.y, few ? 1 : 5, 90, 420);
          this.trainJoin.set(event.logId, { from: { x: img.x, y: img.y }, age: 0 });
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
          const target = { x: view.box.x + view.box.w / 2, y: view.box.y + view.box.h / 2 };
          positions.slice(Math.max(0, carriedBefore - event.cost), carriedBefore).forEach((from, i) => this.fly(from, target, i * 60));
        }
        break;
      }
      case 'buildFail':
        // Above the cost badge, which sits over the bridge the beaver is next to.
        this.label(buildFailText(event), this.lastPose.x, this.lastPose.y - 118, 1700, 50);
        break;
      case 'bridgeOpen': {
        const view = this.bridges.find((b) => b.spec.id === event.bridgeId);
        if (view) {
          const n = few ? 1 : 8;
          for (let i = 0; i < n; i += 1) {
            const t = (i + 0.5) / n;
            const x = view.box.horizontal ? view.box.x + view.box.w * t : view.box.x + view.box.w / 2;
            const y = view.box.horizontal ? view.box.y + view.box.h / 2 : view.box.y + view.box.h * t;
            this.burst('bb-puff', x, y, 1, 40, 600, 1.4);
          }
          this.burst('bb-spark', view.box.x + view.box.w / 2, view.box.y + view.box.h / 2, few ? 1 : 5, 200, 600);
        }
        break;
      }
      case 'finished':
        void time;
        break;
    }
  }

  private draw(alpha: number, time: number, delta: number): void {
    const driver = this.runtime.driver;
    const state = driver.game.state;
    const reduced = this.reduced;
    const pose = driver.pose(alpha);
    const px = { x: unitsToPx(pose.x), y: unitsToPx(pose.y) };

    // Events processed while the page was hidden never reach the scene, so
    // the world logs are reconciled with the engine whenever their count changes.
    if (state.worldLogs.length !== this.worldLogCount) {
      this.worldLogCount = state.worldLogs.length;
      const present = new Set(state.worldLogs);
      for (const [id, img] of this.logs) img.setVisible(present.has(id));
    }

    // Beaver: smooth turn toward its facing, paddle while moving.
    const target = (state.facing / 256) * Math.PI * 2;
    let diff = target - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    this.angle += reduced ? diff : diff * Math.min(1, delta / 70);
    const moved = Math.hypot(px.x - this.lastPose.x, px.y - this.lastPose.y);
    this.walk += moved;
    const frame = moved > 0.01 ? Math.floor(this.walk / 14) % 2 : 0;
    this.beaver
      .setTexture(frame === 0 ? 'bb-beaver-0' : 'bb-beaver-1')
      .setPosition(px.x, px.y)
      .setRotation(this.angle)
      .setDepth(D.sorted + px.y / WORLD_PX + 0.001);
    const constructing = state.construction !== null;
    this.beaver.setScale(S.beaver * (constructing && !reduced ? 1 + Math.sin(time / 45) * 0.03 : 1));
    this.lastPose = px;

    // Log train along the recorded path, with a little rope sway.
    this.path.push(pose.x, pose.y);
    const carried = state.carried;
    const slots: Pose[] = this.path.slots(carried.length, pose);
    const positions: { x: number; y: number }[] = [];
    this.rope.clear();
    this.rope.lineStyle(5, 0xe8d3a3, 0.95);
    this.rope.beginPath();
    const tail = { x: px.x - Math.cos(this.angle) * 40, y: px.y - Math.sin(this.angle) * 40 };
    this.rope.moveTo(tail.x, tail.y);
    this.train.forEach((img, i) => {
      const slot = slots[i];
      const id = carried[i];
      if (!slot || id === undefined) {
        img.setVisible(false);
        return;
      }
      const sway = reduced ? 0 : Math.sin(time / 160 + i * 0.9) * 3;
      let x = unitsToPx(slot.x) - Math.sin(slot.angle) * sway;
      let y = unitsToPx(slot.y) + Math.cos(slot.angle) * sway;
      const join = this.trainJoin.get(id);
      if (join) {
        join.age += delta;
        const t = Math.min(1, join.age / 220);
        const e = 1 - (1 - t) * (1 - t);
        x = join.from.x + (x - join.from.x) * e;
        y = join.from.y + (y - join.from.y) * e - Math.sin(t * Math.PI) * 18;
        if (t >= 1) this.trainJoin.delete(id);
      }
      img.setVisible(true).setPosition(x, y).setRotation(slot.angle).setDepth(D.sorted + y / WORLD_PX);
      this.rope.lineTo(x, y);
      positions.push({ x, y });
    });
    if (positions.length > 0) this.rope.strokePath();
    this.rope.setVisible(positions.length > 0);
    this.lastTrain = positions;

    // Bridges: dashed and badged when closed, planks growing while building, railed when open.
    const targetBridge = !state.finished && state.construction === null ? buildTarget(driver.game) : null;
    for (const view of this.bridges) {
      const status = state.bridges[view.spec.id];
      const targeted = targetBridge?.bridgeId === view.spec.id;
      if (status === 'OPEN') {
        view.deck.setAlpha(1).setCrop();
        view.outline.setVisible(false);
        view.badge.setVisible(false);
      } else if (status === 'BUILDING') {
        const left = state.construction?.ticksLeft ?? 0;
        const total = driver.game.context.rules.buildTicks;
        const progress = Math.min(1, (total - left + alpha) / total);
        view.deck.setAlpha(1).setCrop(0, 0, view.deckLength * progress, view.deck.height);
        view.outline.setVisible(true).setAlpha(0.6);
        view.badge.setVisible(false);
        if (!reduced && time - view.dustAt > 110) {
          view.dustAt = time;
          const t = progress;
          const x = view.box.horizontal ? view.box.x + view.box.w * t : view.box.x + view.box.w / 2;
          const y = view.box.horizontal ? view.box.y + view.box.h / 2 : view.box.y + view.box.h * t;
          this.burst('bb-chip', x, y, 2, 70, 360);
        }
      } else {
        const pulse = reduced ? 0.5 : 0.38 + Math.sin(time / 260) * 0.14;
        view.deck.setAlpha(targeted ? pulse : 0).setCrop();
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
    this.lodge.setScale(S.lodge * (1 + squash), S.lodge * (1 - squash));
    if (!reduced && time - this.smokeAt > 900) {
      this.smokeAt = time;
      this.spawn('bb-puff', this.lodge.x + 41, this.lodge.y - 128, 6 - Math.random() * 12, -30, 2200, 0.8, 2, 0, 0.55);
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

    // Water ripples drift gently (still under reduced motion).
    for (const ripple of this.ripples) {
      if (reduced) {
        ripple.img.setPosition(ripple.x, ripple.y).setAlpha(0.45);
      } else {
        ripple.img
          .setPosition(ripple.x + Math.sin(time / 1100 + ripple.phase) * 5, ripple.y + Math.sin(time / 1700 + ripple.phase) * 1.5)
          .setAlpha(0.3 + (Math.sin(time / 800 + ripple.phase) + 1) * 0.22);
      }
    }

    this.stepEffects(delta);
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
    particle.img.setTexture(key).setPosition(x, y).setVisible(true).setAlpha(alpha).setScale(scale0);
    Object.assign(particle, { vx, vy, life, age: 0, spin: (Math.random() - 0.5) * 8, scale0, scale1, gravity });
  }

  private burst(key: string, x: number, y: number, count: number, speed: number, life: number, scale = 1): void {
    for (let i = 0; i < count; i += 1) {
      const a = Math.random() * Math.PI * 2;
      const s = speed * (0.5 + Math.random() * 0.6);
      this.spawn(key, x, y, Math.cos(a) * s, Math.sin(a) * s - speed * 0.4, life * (0.7 + Math.random() * 0.5), scale, scale * 0.3, speed * 1.2);
    }
  }

  private fly(from: { x: number; y: number }, to: { x: number; y: number }, delay: number): void {
    const img = this.add.image(from.x, from.y, 'bb-log').setDepth(D.fx).setScale(S.trainLog);
    this.flyers.push({ img, from, to, delay, age: 0, dur: 300 });
  }

  private label(text: string, x: number, y: number, life: number, size = 34): void {
    const obj = this.add
      .text(x, y, text, { ...LABEL_STYLE, fontSize: `${size}px` })
      .setOrigin(0.5, 1)
      .setDepth(D.label);
    const clampedX = Math.min(WORLD_PX - obj.width / 2 - 8, Math.max(obj.width / 2 + 8, x));
    obj.setX(clampedX);
    this.labels.push({ text: obj, age: 0, life, x: clampedX, y: Math.max(obj.height + 8, y) });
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
        .setScale(S.trainLog * (1 - 0.5 * t))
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
