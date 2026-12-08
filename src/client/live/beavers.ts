import type * as Phaser from 'phaser';
import { LIVE_RULES, type LiveEvent, type LiveGameState } from '../../shared/contracts/live.ts';
import type { BridgeSpec, DailyManifest } from '../../shared/contracts/manifest.ts';
import { BEAVER, BEAVER_POSE, beaverFrame, bridgeBox, facingAngle, LOG, TILE_PX, unitsToPx, viewOf, WORLD_PX } from '../game/art.ts';
import {
  BONK,
  bonkFrame,
  paintBonkPuff,
  paintBonkRing,
  paintBonkStar,
  paintSafeZoneRing,
  paintTakenBadge,
  scatterArc,
  scatterFrame,
  takenBadgeFrame,
  type ScatterArc,
} from '../game/art/bumps.ts';
import { paintNameTag, releaseNameTags, stackTags, TAG_LIFT, type TagSize } from '../game/art/nametags.ts';
import { sceneArt } from '../game/art/prepaint.ts';
import { HAT_CELL, hatFrame, hatOffset, ME_RING, meRingPulse, paintHatAtlas, paintMeRing, releaseHatAtlases } from '../game/art/rivals.ts';
import { PoseSmoother, Spring } from '../game/motion.ts';
import type { SceneExtension, SceneKit } from '../game/scene-runtime.ts';
import { TICK_MS } from '../game/driver.ts';
import { logBounce, TrainPath } from '../game/train.ts';
import { setDepthIfChanged } from '../game/depth.ts';
import type { ScatterFlight } from './runtime.ts';

/**
 * The live match's layer in the RiverScene (D-037), drawn with the art
 * lane's slot looks (src/client/game/art/rivals.ts, nametags.ts, bumps.ts):
 *  - each other beaver in its slot's atlas (its hat on the solo frames),
 *    with its log train; mine gets the ground ring (my hat is on the
 *    scene's own beaver through the runtime's `playerAtlas`);
 *  - name tags at CSS size whatever the camera zoom, lifted apart when
 *    bunched (compact, then hidden, when crowded); mine says "You";
 *  - the bump bonk (star, dust and a short recoil) and each scattered
 *    log's arc to where the engine put it, landing when it can be picked up;
 *  - a "taken" badge in the builder's look on a bridge someone else builds.
 * Every effect has a still variant under reduced motion. Positions come
 * from the predicted LiveGameState, interpolated between ticks like our
 * own beaver; other beavers glide over rollback corrections (anything past
 * three tiles snaps), stretch as they set off and settle as they stop.
 * Presentation only.
 */

export type BeaverSource = {
  manifest: DailyManifest;
  state(): LiveGameState;
  mySlot: number;
  nameOf(slot: number): string;
  /** The local beaver's interpolated position (world units). */
  myPose(alpha: number): { x: number; y: number };
  pose(slot: number, alpha: number): { x: number; y: number };
  onLiveEvents(listener: (events: LiveEvent[]) => void): () => void;
  /** Logs in the air (the scene leaves them off the ground until they land). */
  flights(): readonly ScatterFlight[];
};

type Rival = {
  slot: number;
  body: Phaser.GameObjects.Image;
  hat: Phaser.GameObjects.Image;
  tinted: boolean;
  visible: boolean;
  shadow: Phaser.GameObjects.Image;
  /** Tight contact shadow under the feet. */
  ao: Phaser.GameObjects.Image;
  logs: Phaser.GameObjects.Image[];
  path: TrainPath;
  /** Drawn position (world px). */
  x: number;
  y: number;
  angle: number;
  walk: number;
  smooth: PoseSmoother;
  squash: Spring;
  walking: boolean;
  gaitFor: number;
};

type TagMeta = {
  key: string;
  width: number;
  height: number;
  ox: number;
  oy: number;
};
type Tag = {
  slot: number;
  img: Phaser.GameObjects.Image;
  texKey: string;
  ox: number;
  oy: number;
  displayW: number;
  displayH: number;
  hidden: boolean | null;
};
type Bonk = {
  at: { x: number; y: number };
  axis: { x: number; y: number };
  slots: [number, number];
  startMs: number;
  star: Phaser.GameObjects.Image;
  ring: Phaser.GameObjects.Image;
  puffs: Phaser.GameObjects.Image[];
};
type Flight = { arc: ScatterArc; startMs: number; img: Phaser.GameObjects.Image; shadow: Phaser.GameObjects.Image };
type Taken = { spec: BridgeSpec; x: number; y: number; img: Phaser.GameObjects.Image | null; builder: number };

const SNAP_PX = TILE_PX * 3;
/** bb-live-1 top speed: 128 world units a tick, 30 ticks a second. */
const SPEED_UNITS_S = 128 * 30;
const STRIDE_PX = 15;
const MAX_TAG_LIFT = 40;

export class LiveBeaversView implements SceneExtension {
  private readonly source: BeaverSource;
  private scene!: Phaser.Scene;
  private beaverResolution = 2;
  private kit!: SceneKit;
  private readonly rivals: Rival[] = [];
  private ring!: Phaser.GameObjects.Image;
  private myHat!: Phaser.GameObjects.Image;
  private myHatTinted = false;
  private readonly tags: Tag[] = [];
  private tagLayout: {
    dpr: number;
    zoom: number;
    count: number;
    key: string;
    until: number;
    sizes: TagSize[];
    metas: TagMeta[];
    stacked: ReturnType<typeof stackTags>;
  } | null = null;
  private readonly bonks: Bonk[] = [];
  private readonly rivalFlash = new Map<number, number>();
  private readonly flying = new Map<string, Flight>();
  private readonly taken: Taken[] = [];
  private pending: LiveEvent[] = [];
  private off: (() => void) | null = null;
  /** Counters for tests: bumps drawn, logs seen flying, tags currently hidden by crowding. */
  drawnBumps = 0;
  drawnScatter = 0;
  hiddenTags = 0;

  constructor(source: BeaverSource) {
    this.source = source;
  }

  private texture(key: string, paint: () => HTMLCanvasElement): string {
    if (!this.scene.textures.exists(key)) this.scene.textures.addCanvas(key, paint());
    return key;
  }

  create(scene: Phaser.Scene, kit: SceneKit): void {
    this.scene = scene;
    this.kit = kit;
    const state = this.source.state();
    const base = sceneArt(this.source.manifest).beaver;
    this.beaverResolution = base.resolution;
    const k = kit.scale.beaver / this.beaverResolution;

    this.ring = scene.add
      .image(
        0,
        0,
        this.texture('bb-me-ring', () => paintMeRing(this.source.mySlot))
      )
      .setOrigin(ME_RING.ox / ME_RING.w, ME_RING.oy / ME_RING.h)
      .setScale(kit.scale.beaver / ME_RING.res)
      .setDepth(kit.depth.shadows - 0.2);

    const hatKey = 'bb-hats';
    if (!scene.textures.exists(hatKey)) {
      const hats = paintHatAtlas(
        state.beavers.map((b) => b.slot),
        this.beaverResolution
      );
      const texture = scene.textures.addCanvas(hatKey, hats.canvas);
      for (const f of hats.frames) texture?.add(f.name, 0, f.x, f.y, f.w, f.h);
    }
    this.myHat = scene.add
      .image(0, 0, hatKey, hatFrame(this.source.mySlot, viewOf(facingAngle(state.beavers[this.source.mySlot]?.facing ?? 0))))
      .setOrigin(HAT_CELL.ox / HAT_CELL.w, HAT_CELL.oy / HAT_CELL.h)
      .setScale(k);
    kit.addSorted?.(this.myHat);

    for (const beaver of state.beavers) {
      this.tags.push({
        slot: beaver.slot,
        img: scene.add.image(0, 0, '__DEFAULT').setDepth(kit.depth.label - 1),
        texKey: '__DEFAULT',
        ox: 0.5,
        oy: 0.5,
        displayW: 0,
        displayH: 0,
        hidden: null,
      });
      if (beaver.slot === this.source.mySlot) continue;
      const x = unitsToPx(beaver.playerX);
      const y = unitsToPx(beaver.playerY);
      const view = viewOf(facingAngle(beaver.facing));
      const rival: Rival = {
        slot: beaver.slot,
        shadow: scene.add.image(x, y, 'bb-shadow').setDepth(kit.depth.shadows).setAlpha(0.9),
        ao: scene.add
          .image(x, y, 'bb-shadow')
          .setDepth(kit.depth.shadows + 0.1)
          .setAlpha(0.5),
        body: scene.add
          .image(x, y, 'bb-beaver', beaverFrame(view, BEAVER_POSE.idle))
          .setOrigin(BEAVER.ox / BEAVER.w, BEAVER.oy / BEAVER.h)
          .setScale(k),
        hat: scene.add
          .image(x, y, hatKey, hatFrame(beaver.slot, view))
          .setOrigin(HAT_CELL.ox / HAT_CELL.w, HAT_CELL.oy / HAT_CELL.h)
          .setScale(k),
        tinted: false,
        visible: true,
        logs: Array.from({ length: 12 }, () =>
          scene.add
            .image(x, y, 'bb-log')
            .setScale(kit.scale.trainLog / LOG.res)
            .setVisible(false)
        ),
        path: new TrainPath(),
        x,
        y,
        angle: facingAngle(beaver.facing),
        walk: 0,
        smooth: new PoseSmoother({ maxSpeed: SPEED_UNITS_S, snap: SNAP_PX * (1024 / TILE_PX) }),
        squash: new Spring(300, 15),
        walking: false,
        gaitFor: 0,
      };
      rival.path.reset(beaver.playerX, beaver.playerY);
      kit.addSorted?.(rival.body);
      kit.addSorted?.(rival.hat);
      for (const log of rival.logs) kit.addSorted?.(log);
      this.rivals.push(rival);
    }

    // Where each bridge's cost badge sits (same rule as the scene), for the "taken" badge.
    for (const spec of this.source.manifest.bridges) {
      const box = bridgeBox(spec);
      const x = box.horizontal ? box.x + box.w / 2 : box.x + box.w > WORLD_PX - TILE_PX * 2 ? box.x - 44 : box.x + box.w + 44;
      const y = !box.horizontal ? box.y + box.h / 2 : box.y < TILE_PX * 1.5 ? box.y + box.h + 40 : box.y - 40;
      this.taken.push({ spec, x, y, img: null, builder: -1 });
    }
    this.texture('bb-bonk-star', paintBonkStar);
    this.texture('bb-bonk-puff', paintBonkPuff);
    this.texture('bb-bonk-ring', paintBonkRing);
    const safeRadiusPx = unitsToPx(LIVE_RULES.lodgeSafeRadius);
    const safeKey = `bb-safe-ring-${Math.round(safeRadiusPx)}`;
    scene.add
      .image(
        unitsToPx(this.source.manifest.lodge.positionX),
        unitsToPx(this.source.manifest.lodge.positionY),
        this.texture(safeKey, () => paintSafeZoneRing(safeRadiusPx))
      )
      .setDepth(kit.depth.ring - 0.1)
      .setAlpha(0.32);
    this.off = this.source.onLiveEvents((events) => this.pending.push(...events));
  }

  draw(alpha: number, time: number, delta: number): void {
    const state = this.source.state();
    const reduced = this.kit.reducedMotion();
    const now = performance.now();
    const a = Math.min(1, Math.max(0, alpha));

    const pendingEvents = this.pending.splice(0);
    for (const event of pendingEvents) this.begin(event, pendingEvents, state, now);
    const recoil = this.stepBonks(now, reduced);
    const myRecoil = recoil.get(this.source.mySlot) ?? { x: 0, y: 0 };
    this.kit.setPlayerRecoil?.(myRecoil.x, myRecoil.y);
    const meState = state.beavers[this.source.mySlot];
    this.kit.setPlayerCooldown?.((meState?.bumpCooldown ?? 0) / LIVE_RULES.bumpCooldownTicks);

    // Mine: the ground ring + hat overlay synced to the scene's own beaver.
    const meRender = this.kit.playerRenderState?.() ?? null;
    const drawn = meRender ?? this.kit.player?.() ?? null;
    const me = drawn ? null : this.source.myPose(alpha);
    const mx = drawn ? drawn.x : unitsToPx(me!.x);
    const my = drawn ? drawn.y : unitsToPx(me!.y);
    this.ring.setPosition(mx, my).setScale((this.kit.scale.beaver / ME_RING.res) * meRingPulse(time, reduced));
    if (meRender) {
      const off = hatOffset(meRender.view, meRender.pose);
      this.myHat
        .setFrame(hatFrame(this.source.mySlot, meRender.view))
        .setPosition(
          meRender.x + off.x * meRender.scaleX * meRender.resolution,
          meRender.y + off.y * meRender.scaleY * meRender.resolution
        )
        .setScale(meRender.scaleX, meRender.scaleY)
        .setAlpha(meRender.alpha);
      if (meRender.tinted !== this.myHatTinted) {
        this.myHatTinted = meRender.tinted;
        if (meRender.tinted) this.myHat.setTint(0xffdf85);
        else this.myHat.clearTint();
      }
      setDepthIfChanged(this.myHat, meRender.depth + 0.0001);
    }

    const grounds = new Map<number, { x: number; y: number }>([[this.source.mySlot, { x: mx, y: my }]]);
    const viewRect = this.scene.cameras.main.worldView;
    const cullMargin = 160;
    for (const rival of this.rivals) {
      const beaver = state.beavers[rival.slot];
      if (!beaver) continue;
      const target = this.source.pose(rival.slot, a);
      const at = rival.smooth.update(target, delta, reduced);
      const nx = unitsToPx(at.x);
      const ny = unitsToPx(at.y);
      let moved = Math.hypot(nx - rival.x, ny - rival.y);
      if (moved > SNAP_PX) {
        rival.path.reset(at.x, at.y);
        moved = 0;
      }
      rival.walk += moved;
      rival.x = nx;
      rival.y = ny;
      const wx = (nx * 1024) / TILE_PX;
      const wy = (ny * 1024) / TILE_PX;
      rival.path.push(wx, wy);

      const onScreen =
        nx >= viewRect.x - cullMargin &&
        nx <= viewRect.right + cullMargin &&
        ny >= viewRect.y - cullMargin &&
        ny <= viewRect.bottom + cullMargin;
      if (!onScreen) {
        if (rival.visible) {
          rival.visible = false;
          rival.body.setVisible(false);
          rival.hat.setVisible(false);
          rival.shadow.setVisible(false);
          rival.ao.setVisible(false);
          for (const log of rival.logs) log.setVisible(false);
        }
        rival.walking = false;
        rival.gaitFor = 0;
        rival.angle = facingAngle(beaver.facing);
        rival.squash.reset();
        continue;
      }
      if (!rival.visible) {
        rival.visible = true;
        rival.body.setVisible(true);
        rival.hat.setVisible(true);
        rival.shadow.setVisible(true);
        rival.ao.setVisible(true);
      }

      const walking = moved > 0.05;
      if (walking === rival.walking) rival.gaitFor = 0;
      else if ((rival.gaitFor += delta) > 60) {
        rival.walking = walking;
        rival.gaitFor = 0;
        if (!reduced && beaver.construction === null && Math.abs(rival.squash.value) < 0.03) rival.squash.kick(walking ? 1.2 : -1.4);
      }
      const sq = reduced ? 0 : rival.squash.step(delta);
      let diff = facingAngle(beaver.facing) - rival.angle;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      rival.angle += reduced ? diff : diff * Math.min(1, delta / 70);
      const pose =
        beaver.construction !== null
          ? BEAVER_POSE.build[reduced ? 0 : Math.floor(time / 120) % 2]!
          : moved > 0.05
            ? reduced
              ? Math.floor(rival.walk / STRIDE_PX) % 2 === 0
                ? 1
                : 3
              : BEAVER_POSE.walk[Math.floor(rival.walk / STRIDE_PX) % 4]!
            : BEAVER_POSE.idle;
      const push = recoil.get(rival.slot) ?? { x: 0, y: 0 };
      const k = this.kit.scale.beaver / this.beaverResolution;
      const flash = Math.max(0, (this.rivalFlash.get(rival.slot) ?? 0) - delta);
      if (flash > 0) {
        this.rivalFlash.set(rival.slot, flash);
        if (!rival.tinted) {
          rival.tinted = true;
          rival.body.setTint(0xffdf85);
          rival.hat.setTint(0xffdf85);
        }
      } else {
        this.rivalFlash.delete(rival.slot);
        if (rival.tinted) {
          rival.tinted = false;
          rival.body.clearTint();
          rival.hat.clearTint();
        }
      }
      const rivalAlpha = beaver.bumpCooldown > 0 ? (reduced ? 0.78 : 0.68 + 0.32 * Math.sin(time / 45)) : 1;
      const view = viewOf(rival.angle);
      const scaleX = k * (1 - sq * 0.55);
      const scaleY = k * (1 + sq);
      const bodyDepth = this.kit.sortedDepth(ny) + 0.0005;
      rival.body
        .setFrame(beaverFrame(view, pose))
        .setPosition(nx + push.x, ny + push.y)
        .setScale(scaleX, scaleY)
        .setAlpha(rivalAlpha);
      setDepthIfChanged(rival.body, bodyDepth);
      const off = hatOffset(view, pose);
      rival.hat
        .setFrame(hatFrame(rival.slot, view))
        .setPosition(
          nx + push.x + off.x * scaleX * this.beaverResolution,
          ny + push.y + off.y * scaleY * this.beaverResolution
        )
        .setScale(scaleX, scaleY)
        .setAlpha(rivalAlpha);
      setDepthIfChanged(rival.hat, bodyDepth + 0.0001);
      const side = Math.abs(Math.cos(rival.angle));
      const rise = 1 - sq * 1.1;
      rival.shadow.setPosition(nx + push.x + 4, ny + push.y + 3).setScale((0.8 + 0.6 * side) * rise, (1.25 - 0.25 * side) * rise);
      rival.ao.setPosition(nx + push.x + 2, ny + push.y + 4).setScale((0.5 + 0.3 * side) * rise, 0.42 * rise);
      grounds.set(rival.slot, { x: nx + push.x, y: ny + push.y });

      const slots = rival.path.slots(beaver.carried.length, { x: wx, y: wy });
      rival.logs.forEach((log, i) => {
        const slot = slots[i];
        if (!slot || i >= beaver.carried.length) {
          log.setVisible(false);
          return;
        }
        const lx = unitsToPx(slot.x);
        const ly = unitsToPx(slot.y) - (reduced ? 0 : logBounce(rival.walk, i));
        setDepthIfChanged(log.setVisible(true).setPosition(lx, ly).setRotation(slot.angle), this.kit.sortedDepth(ly));
      });
    }

    this.drawTags(state, grounds);
    this.stepFlights(now, reduced);
    this.drawTaken(state, time, reduced);
  }

  private begin(event: LiveEvent, batch: readonly LiveEvent[], state: LiveGameState, now: number): void {
    if (event.type !== 'bump') return;
    this.drawnBumps += 1;
    const reduced = this.kit.reducedMotion();
    const a = state.beavers[event.slots[0]];
    const b = state.beavers[event.slots[1]];
    const axis = a && b ? { x: b.playerX - a.playerX, y: b.playerY - a.playerY } : { x: 1, y: 0 };
    const at = { x: unitsToPx(event.x), y: unitsToPx(event.y) };
    const ring = this.scene.add.image(at.x, at.y, 'bb-bonk-ring').setDepth(this.kit.depth.fx - 0.2);
    const star = this.scene.add.image(at.x, at.y - 30, 'bb-bonk-star').setDepth(this.kit.depth.fx);
    const puffs = [0, 1].map(() => this.scene.add.image(at.x, at.y, 'bb-bonk-puff').setDepth(this.kit.depth.fx - 0.5));
    this.bonks.push({ at, axis, slots: event.slots, startMs: now, star, ring, puffs });

    for (const s of event.slots) {
      this.rivalFlash.set(s, 140);
      if (!reduced) {
        const rival = this.rivals.find((r) => r.slot === s);
        rival?.squash.kick(-2.2);
      }
    }
    this.kit.burstAt?.('bb-spark', at.x, at.y - 12, reduced ? 2 : 7, 175, 420, 0.9);
    this.kit.burstAt?.('bb-chip', at.x, at.y, reduced ? 1 : 4, 130, 380, 0.85);
    if (event.slots.includes(this.source.mySlot)) {
      this.kit.kickPlayer?.(-2.2, 140, 0.004, 150);
      const lost = batch.find((e) => e.type === 'scatter' && e.tick === event.tick && e.slot === this.source.mySlot);
      const lostN = lost?.type === 'scatter' ? lost.logs.length : 0;
      if (lostN > 0) this.kit.floatingLabel?.(`-${lostN}`, at.x, at.y - 42, 950, 38);
      else this.kit.floatingLabel?.('BONK!', at.x, at.y - 42, 750, 28);
    }
  }

  /** Advances every bonk; returns each rival's recoil offset (world px). */
  private stepBonks(now: number, reduced: boolean): Map<number, { x: number; y: number }> {
    const recoil = new Map<number, { x: number; y: number }>();
    for (let i = this.bonks.length - 1; i >= 0; i -= 1) {
      const bonk = this.bonks[i]!;
      const frame = bonkFrame(now - bonk.startMs, reduced, bonk.axis);
      if (frame.done) {
        bonk.star.destroy();
        bonk.ring.destroy();
        for (const p of bonk.puffs) p.destroy();
        this.bonks.splice(i, 1);
        continue;
      }
      bonk.star
        .setScale(frame.star.scale / BONK.res)
        .setAlpha(frame.star.alpha)
        .setRotation(frame.star.rotation);
      bonk.ring.setScale(frame.ring.scale / BONK.res).setAlpha(frame.ring.alpha);
      bonk.puffs.forEach((img, j) => {
        const puff = frame.puffs[j];
        if (!puff) {
          img.setVisible(false);
          return;
        }
        img
          .setVisible(true)
          .setPosition(bonk.at.x + puff.dx, bonk.at.y + puff.dy)
          .setScale(puff.scale / BONK.res)
          .setAlpha(puff.alpha);
      });
      const length = Math.hypot(bonk.axis.x, bonk.axis.y) || 1;
      const ux = bonk.axis.x / length;
      const uy = bonk.axis.y / length;
      recoil.set(bonk.slots[0], { x: -ux * frame.recoil, y: -uy * frame.recoil });
      recoil.set(bonk.slots[1], { x: ux * frame.recoil, y: uy * frame.recoil });
    }
    return recoil;
  }

  private tagKey(slot: number, size: TagSize, dpr: number): TagMeta {
    const me = slot === this.source.mySlot;
    const tag = paintNameTag(this.source.nameOf(slot), slot, { me, dpr, size });
    const key = `bb-tag-${slot}-${size}-${dpr}-${tag.text}`;
    this.texture(key, () => tag.canvas);
    return { key, width: tag.width, height: tag.height, ox: tag.anchorX / tag.width, oy: tag.anchorY / tag.height };
  }

  /** Name tags at CSS size over each beaver's head, lifted apart when bunched. */
  private drawTags(state: LiveGameState, grounds: Map<number, { x: number; y: number }>): void {
    const camera = this.scene.cameras.main;
    const zoom = camera.zoom || 1;
    const dpr = Math.max(1, Math.round(this.kit.pixelRatio() * 2) / 2);
    const view = camera.worldView;
    const toCss = (x: number, y: number): { x: number; y: number } => ({ x: ((x - view.x) * zoom) / dpr, y: ((y - view.y) * zoom) / dpr });
    for (const t of this.tags) {
      if ((!grounds.has(t.slot) || !state.beavers[t.slot]) && !t.hidden) {
        t.img.setVisible(false);
        t.hidden = true;
      }
    }
    const live = this.tags.filter((t) => grounds.has(t.slot) && state.beavers[t.slot]);
    const layout = (sizes: TagSize[]) => {
      const metas = live.map((t, i) => this.tagKey(t.slot, sizes[i]!, dpr));
      const boxes = live.map((t, i) => {
        const g = grounds.get(t.slot)!;
        const tip = toCss(g.x, g.y - TAG_LIFT);
        return { x: tip.x, y: tip.y, width: metas[i]!.width, height: metas[i]!.height, me: t.slot === this.source.mySlot };
      });
      return { metas, stacked: stackTags(boxes, { maxLift: MAX_TAG_LIFT }) };
    };
    // Reconsider crowding at 20 Hz; skip string allocation between checks when dpr/zoom/count match.
    const now = performance.now();
    const layoutValid =
      this.tagLayout !== null &&
      this.tagLayout.dpr === dpr &&
      this.tagLayout.zoom === zoom &&
      this.tagLayout.count === live.length &&
      now < this.tagLayout.until;
    if (!layoutValid) {
      const key = `${dpr}:${zoom}:${live.map((t) => `${t.slot}:${this.source.nameOf(t.slot)}`).join('|')}`;
      if (!this.tagLayout || this.tagLayout.key !== key || now >= this.tagLayout.until) {
        let sizes: TagSize[] = live.map(() => 'regular');
        let { metas, stacked } = layout(sizes);
        if (stacked.some((s) => s.crowded)) {
          sizes = stacked.map((s) => (s.crowded ? 'compact' : 'regular'));
          ({ metas, stacked } = layout(sizes));
        }
        this.tagLayout = { dpr, zoom, count: live.length, key, until: now + 50, sizes, metas, stacked };
      }
    }
    const { sizes, metas, stacked } = this.tagLayout!;
    this.hiddenTags = 0;
    live.forEach((t, i) => {
      const g = grounds.get(t.slot)!;
      const meta = metas[i]!;
      const { lift, crowded } = stacked[i]!;
      const hide = crowded && sizes[i] === 'compact' && t.slot !== this.source.mySlot;
      if (hide) this.hiddenTags += 1;
      if (t.texKey !== meta.key) {
        t.img.setTexture(meta.key);
        t.texKey = meta.key;
      }
      if (t.ox !== meta.ox || t.oy !== meta.oy) {
        t.img.setOrigin(meta.ox, meta.oy);
        t.ox = meta.ox;
        t.oy = meta.oy;
      }
      const displayW = (meta.width * dpr) / zoom;
      const displayH = (meta.height * dpr) / zoom;
      if (t.displayW !== displayW || t.displayH !== displayH) {
        t.img.setDisplaySize(displayW, displayH);
        t.displayW = displayW;
        t.displayH = displayH;
      }
      if (t.hidden !== hide) {
        t.img.setVisible(!hide);
        t.hidden = hide;
      }
      t.img.setPosition(g.x, g.y - TAG_LIFT - (lift * dpr) / zoom);
    });
  }

  /** Scattered logs arc to their landing tiles; the scene shows them on the ground once they land. */
  private stepFlights(now: number, reduced: boolean): void {
    const current = new Map(this.source.flights().map((f) => [f.id, f]));
    for (const [id, flight] of this.flying) {
      if (current.has(id)) continue;
      this.kit.burstAt?.('bb-puff', flight.arc.to.x, flight.arc.to.y, reduced ? 1 : 3, 55, 320, 0.7);
      this.kit.burstAt?.('bb-ring', flight.arc.to.x, flight.arc.to.y, 1, 0, 360, 0.7);
      flight.img.destroy();
      flight.shadow.destroy();
      this.flying.delete(id);
    }
    for (const f of current.values()) {
      let flight = this.flying.get(f.id);
      if (!flight) {
        this.drawnScatter += 1;
        const arc = scatterArc({ x: unitsToPx(f.from.x), y: unitsToPx(f.from.y) }, { x: unitsToPx(f.to.x), y: unitsToPx(f.to.y) });
        flight = {
          arc,
          startMs: f.startMs,
          img: this.scene.add.image(arc.from.x, arc.from.y, 'bb-log').setScale(this.kit.scale.log / LOG.res),
          shadow: this.scene.add.image(arc.from.x, arc.from.y, 'bb-shadow').setDepth(this.kit.depth.shadows),
        };
        this.flying.set(f.id, flight);
      }
      const frame = scatterFrame(flight.arc, (now - flight.startMs) / TICK_MS, reduced);
      flight.img
        .setPosition(frame.x, frame.y - frame.lift)
        .setRotation(frame.angle)
        .setAlpha(frame.alpha);
      setDepthIfChanged(flight.img, this.kit.sortedDepth(frame.y) + 0.002);
      flight.shadow
        .setPosition(frame.x + 3, frame.y + 5)
        .setScale(0.62 * this.kit.scale.log * frame.shadow, 0.42 * this.kit.scale.log * frame.shadow)
        .setAlpha(frame.alpha);
    }
  }

  /** A bridge someone else is building shows the builder's "taken" badge where its cost badge was. */
  private drawTaken(state: LiveGameState, time: number, reduced: boolean): void {
    const beat = takenBadgeFrame(time, reduced);
    for (const t of this.taken) {
      const builder = state.bridges[t.spec.id] === 'BUILDING' ? (state.bridgeBuilders[t.spec.id] ?? -1) : -1;
      if (builder < 0 || builder === this.source.mySlot) {
        t.img?.setVisible(false);
        continue;
      }
      const key = this.texture(`bb-taken-${builder}-${beat.frame}`, () => paintTakenBadge(builder, beat.frame));
      if (!t.img) t.img = this.scene.add.image(t.x, t.y, key).setDepth(this.kit.depth.badge).setScale(this.kit.scale.badge);
      t.img
        .setTexture(key)
        .setVisible(true)
        .setY(t.y + beat.bob);
      t.builder = builder;
    }
  }

  destroy(): void {
    this.off?.();
    this.off = null;
    // Slot hat atlas and tags are match-scoped canvases; release after a match.
    releaseHatAtlases();
    releaseNameTags();
  }
}
