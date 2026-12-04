import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  facingAngle,
  facingCamera,
  growFromEnd,
  inRect,
  lightFocus,
  projectEllipsoid,
  projectPoint,
  shadowOffset,
  TILT,
  uprightAngle,
  viewAngle,
  viewOf,
  walkPose,
  wrapAngle,
} from '../../src/client/game/art/geometry.ts';
import { layoutDecorations, layoutProps, lodgeBase } from '../../src/client/game/art/layout.ts';
import { logBounce, ropeSag } from '../../src/client/game/train.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { Tile } from '../../src/shared/contracts/rules.ts';

const manifest = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;
const close = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps;

describe('3/4 projection', () => {
  it('keeps the camera tilt a unit rotation, so a sphere projects to a circle', () => {
    assert.ok(close(TILT.ground ** 2 + TILT.height ** 2, 1));
    for (const heading of [0, 0.7, Math.PI / 2, 2.4, Math.PI, -1.1]) {
      const e = projectEllipsoid([0, 0, 0], [7, 7, 7], heading);
      assert.ok(close(e.rx, 7, 1e-6) && close(e.ry, 7, 1e-6), `circle at heading ${heading}`);
    }
  });

  it('shows a side-on body at full length and foreshortens it end-on', () => {
    const side = projectEllipsoid([0, 0, 0], [16, 10, 8], 0);
    assert.ok(close(side.rx, 16, 1e-6), 'east-facing length is unchanged');
    assert.ok(close(side.ry, Math.hypot(10 * TILT.ground, 8 * TILT.height), 1e-6));
    const endOn = projectEllipsoid([0, 0, 0], [16, 10, 8], Math.PI / 2);
    assert.ok(close(Math.min(endOn.rx, endOn.ry), 10, 1e-6), 'south-facing width is the side axis');
    assert.ok(close(Math.max(endOn.rx, endOn.ry), Math.hypot(16 * TILT.ground, 8 * TILT.height), 1e-6));
  });

  it('raises height up the screen and puts the near side in front', () => {
    const up = projectPoint([0, 0, 10], 0);
    assert.ok(close(up.x, 0) && close(up.y, -10 * TILT.height));
    const facingSouth = Math.PI / 2;
    assert.ok(projectPoint([10, 0, 0], facingSouth).depth > projectPoint([-10, 0, 0], facingSouth).depth, 'the head is nearer than the tail when facing the camera');
    assert.ok(facingCamera([1, 0, 0], facingSouth) > 0, 'a face toward the camera is visible');
    assert.ok(facingCamera([1, 0, 0], -Math.PI / 2) < 0, 'a face turned away is hidden');
    assert.ok(facingCamera([0, 1, 0], 0) > 0 && facingCamera([0, -1, 0], 0) < 0, 'only the near eye shows side-on');
  });

  it('lights every shape from the upper left and casts shadows down and right', () => {
    const f = lightFocus(10, 6, 0);
    assert.ok(f.x < 0 && f.y < 0);
    const turned = lightFocus(10, 6, Math.PI);
    assert.ok(turned.x > 0 && turned.y > 0, 'a half-turned ellipse puts its focus on the other side of its own frame');
    const s = shadowOffset(40);
    assert.ok(s.x > 0 && s.y > 0 && s.x > s.y);
  });
});

describe('beaver facings and walk cycle', () => {
  it('maps engine facings to the eight painted views', () => {
    assert.equal(viewOf(facingAngle(0)), 0, 'east');
    assert.equal(viewOf(facingAngle(32)), 1, 'south-east');
    assert.equal(viewOf(facingAngle(64)), 2, 'south');
    assert.equal(viewOf(facingAngle(128)), 4, 'west');
    assert.equal(viewOf(facingAngle(192)), 6, 'north');
    assert.equal(viewOf(facingAngle(224)), 7, 'north-east');
    assert.equal(viewOf(-Math.PI / 2), 6, 'negative angles wrap');
    assert.equal(viewOf(facingAngle(15)), 0);
    assert.equal(viewOf(facingAngle(17)), 1);
    for (let v = 0; v < 8; v += 1) assert.equal(viewOf(viewAngle(v)), v);
  });

  it('bobs on passing poses and squashes on contact poses', () => {
    const poses = [0, 1, 2, 3].map((k) => walkPose(k));
    assert.ok(close(poses[0]!.bob, 1) && close(poses[2]!.bob, 1));
    assert.ok(close(poses[1]!.squash, 1) && close(poses[3]!.squash, 1));
    assert.ok(close(poses[1]!.stride, 1) && close(poses[3]!.stride, -1), 'legs swap between contact poses');
    for (const p of poses) assert.ok(p.lift[0] >= 0 && p.lift[1] >= 0 && p.lift[0] * p.lift[1] === 0, 'one diagonal pair lifts at a time');
  });

  it('turns logs so their lit side stays up', () => {
    for (let a = -7; a <= 7; a += 0.37) {
      const u = uprightAngle(a);
      assert.ok(u > -Math.PI / 2 - 1e-12 && u <= Math.PI / 2 + 1e-12, `${a} -> ${u}`);
      const turns = (a - u) / Math.PI;
      assert.ok(close(turns, Math.round(turns), 1e-9), 'the same line, turned by whole half turns');
    }
    assert.ok(close(wrapAngle(3 * Math.PI), Math.PI));
  });
});

describe('props, bridges and the log train', () => {
  it('places one prop per tree and rock tile, pines only where nothing walks behind them', () => {
    const props = layoutProps(manifest);
    const n = manifest.world.widthTiles;
    const blockers = manifest.world.tiles.filter((t) => t === Tile.TREE || t === Tile.ROCK).length;
    assert.equal(props.filter((p) => !p.filler).length, blockers);
    for (const p of props) {
      const tx = p.tile % n;
      const ty = Math.floor(p.tile / n);
      if (p.filler) {
        assert.ok(p.border && p.baked && ty < n - 1, 'fillers thicken only the top and side forest, painted into the ground');
        continue;
      }
      assert.ok(p.x >= tx * 64 - 10 && p.x < (tx + 1) * 64 + 10, 'stands on its tile');
      assert.ok(p.y >= ty * 64 && p.y < (ty + 1) * 64);
      if (p.kind === 'pine') assert.ok(p.border && ty < n - 1, `pine at ${tx},${ty} is on the top row or a side column`);
      if (p.kind === 'rock') assert.equal(manifest.world.tiles[p.tile], Tile.ROCK);
      else assert.equal(manifest.world.tiles[p.tile], Tile.TREE);
      assert.equal(p.baked, p.border && ty < n - 1, 'only the border forest nothing walks behind is baked into the ground');
    }
    const kinds = new Set(props.map((p) => p.kind));
    assert.ok(kinds.has('tree') && kinds.has('pine') && kinds.has('birch') && kinds.has('rock'), 'a mixed forest');
    assert.deepEqual(layoutProps(manifest), props, 'deterministic per map');
    const lodge = lodgeBase(manifest);
    assert.ok(lodge.y < (manifest.lodge.positionY * 64) / 1024, 'the lodge stands behind its bank ring');
  });

  it('keeps bushes and flowers off logs, anchors, the start and the lodge ring', () => {
    const n = manifest.world.widthTiles;
    const decorations = layoutDecorations(manifest);
    assert.deepEqual(layoutDecorations(manifest), decorations, 'deterministic per map');
    const field = decorations.filter((d) => d.kind === 'flowers' || d.variant !== 2);
    assert.ok(field.length > 0 && decorations.length > field.length, 'field decorations and undergrowth');
    const tileOf = (x: number, y: number): [number, number] => [Math.floor(x / 64), Math.floor(y / 64)];
    const near = (a: [number, number], b: [number, number], reach: number): boolean => Math.abs(a[0] - b[0]) <= reach && Math.abs(a[1] - b[1]) <= reach;
    const units = (x: number, y: number): [number, number] => tileOf((x * 64) / 1024, (y * 64) / 1024);
    for (const d of field) {
      const at = tileOf(d.x, d.y);
      assert.equal(manifest.world.tiles[at[1] * n + at[0]], Tile.GRASS, 'on open grass');
      for (const log of manifest.logs) assert.ok(!near(at, units(log.positionX, log.positionY), 1), 'clear of every log');
      for (const bridge of manifest.bridges) for (const a of bridge.anchors) assert.ok(!near(at, units(a.positionX, a.positionY), 1), 'clear of anchors');
      assert.ok(!near(at, units(manifest.playerStart.positionX, manifest.playerStart.positionY), 1), 'clear of the start');
      assert.ok(!near(at, units(manifest.lodge.positionX, manifest.lodge.positionY), 2), 'clear of the lodge ring');
    }
  });

  it('grows a bridge from the bank the beaver builds on', () => {
    const across = { x: 704, y: 512, w: 128, h: 64, horizontal: true };
    assert.equal(growFromEnd(across, { x: 680, y: 540 }), false);
    assert.equal(growFromEnd(across, { x: 860, y: 540 }), true);
    const down = { x: 704, y: 512, w: 64, h: 128, horizontal: false };
    assert.equal(growFromEnd(down, { x: 730, y: 500 }), false);
    assert.equal(growFromEnd(down, { x: 730, y: 660 }), true);
    assert.ok(inRect({ x: 5, y: 5 }, { x: 0, y: 0, w: 10, h: 10 }) && !inRect({ x: 11, y: 5 }, { x: 0, y: 0, w: 10, h: 10 }));
  });

  it('bounces carried logs within a small height and sags the rope between them', () => {
    for (let walked = 0; walked < 400; walked += 7) {
      for (let i = 0; i < 12; i += 1) {
        const b = logBounce(walked, i);
        assert.ok(b >= 0 && b <= 2.6);
      }
    }
    assert.notEqual(logBounce(40, 0), logBounce(40, 1), 'neighbouring logs are out of step');
    const a = { x: 0, y: 0 };
    const b = { x: 40, y: 0 };
    const rope = ropeSag(a, b, 4, 6);
    assert.equal(rope.length, 7);
    assert.deepEqual(rope[0], a);
    assert.ok(close(rope[6]!.x, 40) && close(rope[6]!.y, 0));
    assert.ok(close(rope[3]!.y, 4), 'the middle hangs exactly `sag` below the line');
    assert.ok(rope.every((p) => p.y >= 0), 'gravity pulls down the screen');
  });
});
