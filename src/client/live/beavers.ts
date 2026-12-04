import type * as Phaser from 'phaser';
import type { LiveEvent, LiveGameState } from '../../shared/contracts/live.ts';
import { BEAVER, BEAVER_POSE, beaverFrame, facingAngle, LOG, unitsToPx, viewOf } from '../game/art.ts';
import type { SceneExtension, SceneKit } from '../game/scene-runtime.ts';
import { logBounce, TrainPath } from '../game/train.ts';
import { slotColour } from './colours.ts';

/**
 * The live match's extra layer in the RiverScene (an adapter the camera and
 * art lanes can replace): the other beavers with their slot colour, a name
 * tag and their log train; a ring and "You" under the local beaver; and the
 * bump and scatter effects. Positions come straight from the predicted
 * LiveGameState; other beavers are smoothed so a rollback correction glides
 * instead of jumping (anything over three tiles snaps).
 */

export type BeaverSource = {
  state(): LiveGameState;
  mySlot: number;
  nameOf(slot: number): string;
  /** The local beaver's interpolated position (world units). */
  myPose(alpha: number): { x: number; y: number };
  onLiveEvents(listener: (events: LiveEvent[]) => void): () => void;
};

type Rival = {
  slot: number;
  body: Phaser.GameObjects.Image;
  shadow: Phaser.GameObjects.Image;
  tag: Phaser.GameObjects.Text;
  logs: Phaser.GameObjects.Image[];
  path: TrainPath;
  x: number;
  y: number;
  angle: number;
  walk: number;
};

type Fx = { img: Phaser.GameObjects.Image | Phaser.GameObjects.Text; from: { x: number; y: number }; to: { x: number; y: number }; age: number; life: number; delay: number; kind: 'fly' | 'pop' | 'rise' };

const SNAP_PX = 64 * 3;
const STRIDE_PX = 15;

const TAG_STYLE = (css: string): Phaser.Types.GameObjects.Text.TextStyle => ({
  fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  fontSize: '30px',
  fontStyle: '800',
  color: '#fff6e3',
  backgroundColor: css,
  padding: { x: 10, y: 4 },
});

export class LiveBeaversView implements SceneExtension {
  private readonly source: BeaverSource;
  private scene!: Phaser.Scene;
  private kit!: SceneKit;
  private readonly rivals: Rival[] = [];
  private ring!: Phaser.GameObjects.Graphics;
  private youTag!: Phaser.GameObjects.Text;
  private readonly fx: Fx[] = [];
  private pending: LiveEvent[] = [];
  private off: (() => void) | null = null;
  /** Counters for tests: bumps and scattered logs drawn. */
  drawnBumps = 0;
  drawnScatter = 0;

  constructor(source: BeaverSource) {
    this.source = source;
  }

  create(scene: Phaser.Scene, kit: SceneKit): void {
    this.scene = scene;
    this.kit = kit;
    const state = this.source.state();
    this.ring = scene.add.graphics().setDepth(kit.depth.shadows + 0.5);
    const mine = slotColour(this.source.mySlot);
    this.youTag = scene.add.text(0, 0, 'You', TAG_STYLE(mine.css)).setOrigin(0.5, 1).setDepth(kit.depth.label - 1);
    for (const beaver of state.beavers) {
      if (beaver.slot === this.source.mySlot) continue;
      const colour = slotColour(beaver.slot);
      const x = unitsToPx(beaver.playerX);
      const y = unitsToPx(beaver.playerY);
      const k = kit.scale.beaver / BEAVER.res;
      const rival: Rival = {
        slot: beaver.slot,
        shadow: scene.add.image(x, y, 'bb-shadow').setDepth(kit.depth.shadows).setAlpha(0.85),
        body: scene.add
          .image(x, y, 'bb-beaver', beaverFrame(viewOf(facingAngle(beaver.facing)), BEAVER_POSE.idle))
          .setOrigin(BEAVER.ox / BEAVER.w, BEAVER.oy / BEAVER.h)
          .setScale(k)
          .setTint(colour.tint),
        tag: scene.add.text(x, y, this.source.nameOf(beaver.slot), TAG_STYLE(colour.css)).setOrigin(0.5, 1).setDepth(kit.depth.label - 1).setAlpha(0.92),
        logs: Array.from({ length: 12 }, () =>
          scene.add.image(x, y, 'bb-log').setScale(kit.scale.trainLog / LOG.res).setVisible(false).setTint(colour.logTint)
        ),
        path: new TrainPath(),
        x,
        y,
        angle: facingAngle(beaver.facing),
        walk: 0,
      };
      rival.path.reset(beaver.playerX, beaver.playerY);
      this.rivals.push(rival);
    }
    this.off = this.source.onLiveEvents((events) => this.pending.push(...events));
  }

  draw(alpha: number, time: number, delta: number): void {
    const state = this.source.state();
    const reduced = this.kit.reducedMotion();
    const follow = reduced ? 1 : Math.min(1, delta / 70);

    // The local beaver: a ring in its colour and a "You" tag.
    const me = this.source.myPose(alpha);
    const mx = unitsToPx(me.x);
    const my = unitsToPx(me.y);
    const colour = slotColour(this.source.mySlot);
    this.ring.clear();
    this.ring.lineStyle(6, colour.tint, 0.95);
    this.ring.strokeEllipse(mx, my + 2, 70, 34);
    this.youTag.setPosition(mx, my - 78);

    for (const rival of this.rivals) {
      const beaver = state.beavers[rival.slot];
      if (!beaver) continue;
      const tx = unitsToPx(beaver.playerX);
      const ty = unitsToPx(beaver.playerY);
      if (Math.hypot(tx - rival.x, ty - rival.y) > SNAP_PX) {
        rival.x = tx;
        rival.y = ty;
        rival.path.reset(beaver.playerX, beaver.playerY);
      }
      const nx = rival.x + (tx - rival.x) * follow;
      const ny = rival.y + (ty - rival.y) * follow;
      const moved = Math.hypot(nx - rival.x, ny - rival.y);
      rival.walk += moved;
      rival.x = nx;
      rival.y = ny;
      const target = facingAngle(beaver.facing);
      let diff = target - rival.angle;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      rival.angle += reduced ? diff : diff * Math.min(1, delta / 70);
      const building = beaver.construction !== null;
      const pose = building
        ? BEAVER_POSE.build[reduced ? 0 : Math.floor(time / 120) % 2]!
        : moved > 0.05
          ? BEAVER_POSE.walk[Math.floor(rival.walk / STRIDE_PX) % 4]!
          : BEAVER_POSE.idle;
      rival.body.setFrame(beaverFrame(viewOf(rival.angle), pose)).setPosition(nx, ny).setDepth(this.kit.sortedDepth(ny) + 0.0005);
      rival.shadow.setPosition(nx + 4, ny + 3);
      rival.tag.setPosition(nx, ny - 78);

      // Their train follows the path they walked (no rope; the art lane may add one).
      const wx = (nx * 1024) / 64;
      const wy = (ny * 1024) / 64;
      rival.path.push(wx, wy);
      const slots = rival.path.slots(beaver.carried.length, { x: wx, y: wy });
      rival.logs.forEach((log, i) => {
        const slot = slots[i];
        if (!slot || i >= beaver.carried.length) {
          log.setVisible(false);
          return;
        }
        const lx = unitsToPx(slot.x);
        const ly = unitsToPx(slot.y) - (reduced ? 0 : logBounce(rival.walk, i));
        log.setVisible(true).setPosition(lx, ly).setRotation(slot.angle).setDepth(this.kit.sortedDepth(ly));
      });
    }

    for (const event of this.pending.splice(0)) this.effect(event, reduced);
    this.stepFx(delta);
  }

  private effect(event: LiveEvent, reduced: boolean): void {
    const scene = this.scene;
    if (event.type === 'bump') {
      this.drawnBumps += 1;
      const x = unitsToPx(event.x);
      const y = unitsToPx(event.y);
      const n = reduced ? 1 : 7;
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2;
        const img = scene.add.image(x, y, 'bb-spark').setDepth(this.kit.depth.fx).setScale(1.2);
        this.fx.push({ img, from: { x, y }, to: { x: x + Math.cos(a) * 70, y: y + Math.sin(a) * 50 }, age: 0, life: 420, delay: 0, kind: 'pop' });
      }
      const label = scene.add
        .text(x, y - 40, 'Bump!', { fontFamily: 'system-ui, sans-serif', fontSize: '52px', fontStyle: '900', color: '#fff6e3', stroke: '#3a2313', strokeThickness: 12 })
        .setOrigin(0.5, 1)
        .setDepth(this.kit.depth.label);
      this.fx.push({ img: label, from: { x, y: y - 40 }, to: { x, y: y - 120 }, age: 0, life: 1100, delay: 0, kind: 'rise' });
      if (!reduced) this.scene.cameras.main.shake(120, 0.003);
    } else if (event.type === 'scatter') {
      this.drawnScatter += event.logs.length;
      const bump = { x: 0, y: 0 };
      const beaver = this.source.state().beavers[event.slot];
      if (beaver) {
        bump.x = unitsToPx(beaver.playerX);
        bump.y = unitsToPx(beaver.playerY);
      }
      event.logs.forEach((log, i) => {
        const img = scene.add.image(bump.x, bump.y, 'bb-log').setScale(this.kit.scale.log / LOG.res).setDepth(this.kit.depth.fx);
        this.fx.push({ img, from: { ...bump }, to: { x: unitsToPx(log.x), y: unitsToPx(log.y) }, age: 0, life: reduced ? 1 : 320, delay: i * 40, kind: 'fly' });
      });
    }
  }

  private stepFx(delta: number): void {
    for (let i = this.fx.length - 1; i >= 0; i -= 1) {
      const f = this.fx[i]!;
      f.age += delta;
      const t = Math.min(1, Math.max(0, (f.age - f.delay) / f.life));
      const ease = 1 - (1 - t) * (1 - t);
      const x = f.from.x + (f.to.x - f.from.x) * ease;
      let y = f.from.y + (f.to.y - f.from.y) * ease;
      if (f.kind === 'fly') y -= Math.sin(t * Math.PI) * 60;
      f.img.setPosition(x, y);
      if (f.kind !== 'fly') f.img.setAlpha(1 - t);
      if (t >= 1) {
        f.img.destroy();
        this.fx.splice(i, 1);
      }
    }
  }

  /** For a future mini-map (camera lane): every beaver with its colour, and the ground logs. */
  minimapData(): { beavers: { slot: number; x: number; y: number; tint: number; me: boolean }[]; logs: { x: number; y: number }[] } {
    const state = this.source.state();
    return {
      beavers: state.beavers.map((b) => ({ slot: b.slot, x: b.playerX, y: b.playerY, tint: slotColour(b.slot).tint, me: b.slot === this.source.mySlot })),
      logs: state.worldLogs.map((l) => ({ x: l.x, y: l.y })),
    };
  }

  destroy(): void {
    this.off?.();
    this.off = null;
  }
}
