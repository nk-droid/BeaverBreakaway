import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { RETURN_HOME_MS, announcementFor, buildFailText, buildHintOf, hudStateOf, toastFor } from '../../src/client/game/hud.ts';
import { TRAIN_LEAD, TRAIN_SPACING, TrainPath } from '../../src/client/game/train.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { createGame } from '../../src/shared/game/index.ts';

const manifest = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

describe('HUD bindings', () => {
  it('derives the contextual build button from the engine', () => {
    const game = createGame(manifest);
    assert.deepEqual(buildHintOf(game), { kind: 'none' });
    const anchor = manifest.bridges[0]?.anchors[0];
    assert.ok(anchor);
    game.state.playerX = anchor.positionX;
    game.state.playerY = anchor.positionY;
    assert.deepEqual(buildHintOf(game), { kind: 'short', cost: 3, need: 3 });
    game.state.carried.push('log-01', 'log-02');
    assert.deepEqual(buildHintOf(game), { kind: 'short', cost: 3, need: 1 });
    game.state.carried.push('log-03');
    assert.deepEqual(buildHintOf(game), { kind: 'ready', cost: 3 });
    game.state.construction = { bridgeId: 'bridge-mid', ticksLeft: 10 };
    assert.deepEqual(buildHintOf(game), { kind: 'building' });
  });

  it('warns to head home only near the end with logs carried', () => {
    const game = createGame(manifest);
    assert.equal(hudStateOf(game, RETURN_HOME_MS).returnHome, false, 'empty train');
    game.state.carried.push('log-01');
    assert.equal(hudStateOf(game, RETURN_HOME_MS + 1).returnHome, false);
    assert.equal(hudStateOf(game, RETURN_HOME_MS).returnHome, true);
    assert.equal(hudStateOf(game, 0).returnHome, false, 'over');
    assert.deepEqual(hudStateOf(game, 5000), { score: 0, carried: 1, capacity: 12, timeLeftMs: 5000, returnHome: true });
  });

  it('explains failed build presses briefly', () => {
    assert.equal(buildFailText({ type: 'buildFail', tick: 3, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 }), 'Move closer to a bridge marker');
    assert.equal(buildFailText({ type: 'buildFail', tick: 3, reason: 'NEED_LOGS', bridgeId: 'b', need: 1 }), 'Need 1 more log to build');
    assert.equal(buildFailText({ type: 'buildFail', tick: 3, reason: 'NEED_LOGS', bridgeId: 'b', need: 2 }), 'Need 2 more logs to build');
    assert.equal(announcementFor({ type: 'deposit', tick: 9, count: 4, score: 10 }), 'Banked 4 logs. Score 10.');
    assert.equal(announcementFor({ type: 'pickup', tick: 9, logId: 'log-01', carried: 1 }), null);
  });

  it('shows moments as an icon and a word or two, keeping the sentence for screen readers', () => {
    assert.deepEqual(toastFor({ type: 'buildFail', tick: 3, reason: 'MOVE_CLOSER', bridgeId: null, need: 0 }), { icon: 'bridge', text: 'Get closer' });
    assert.deepEqual(toastFor({ type: 'buildFail', tick: 3, reason: 'NEED_LOGS', bridgeId: 'b', need: 2 }), { icon: 'log', text: 'Need 2 more' });
    assert.deepEqual(toastFor({ type: 'bridgeOpen', tick: 3, bridgeId: 'b' }), { icon: 'bridge', text: 'Open!' });
    // The scene already draws a deposit's +N at the lodge and "Full!" over the beaver: screen readers only.
    assert.equal(toastFor({ type: 'deposit', tick: 9, count: 4, score: 10 }), null);
    assert.equal(toastFor({ type: 'capacityReached', tick: 3 }), null);
  });
});

describe('log train path', () => {
  it('spaces logs evenly along a straight path', () => {
    const path = new TrainPath();
    for (let x = 0; x <= 8000; x += 16) path.push(x, 500);
    const slots = path.slots(5, { x: 8000, y: 500 });
    slots.forEach((slot, i) => {
      assert.ok(Math.abs(slot.x - (8000 - TRAIN_LEAD - i * TRAIN_SPACING)) < 1, `slot ${i} at ${slot.x}`);
      assert.equal(slot.y, 500);
      assert.equal(slot.angle, 0);
    });
  });

  it('follows corners and never produces invalid positions on a short path', () => {
    const path = new TrainPath();
    for (let y = 0; y <= 3000; y += 50) path.push(1000, y);
    for (let x = 1000; x <= 3000; x += 50) path.push(x, 3000);
    const slots = path.slots(8, { x: 3000, y: 3000 });
    for (let i = 1; i < slots.length; i += 1) {
      const a = slots[i - 1]!;
      const b = slots[i]!;
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= TRAIN_SPACING + 1);
    }
    assert.ok(slots.some((s) => s.x === 1000), 'later logs are on the vertical leg');
    const fresh = new TrainPath();
    fresh.reset(500, 500);
    for (const slot of fresh.slots(12, { x: 500, y: 500 })) assert.ok(Number.isFinite(slot.x) && Number.isFinite(slot.y));
  });
});

it('the single-pass train matches independent path queries through turns, trimmed and short paths', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const path = new TrainPath();
    let x = 1000, y = 1000;
    let random = seed;
    path.reset(x, y);
    for (let i = 0; i < 500; i++) {
      random = (Math.imul(random, 1664525) + 1013904223) | 0;
      x += ((random >>> 8) % 3 - 1) * 73;
      y += ((random >>> 16) % 3 - 1) * 91;
      path.push(x, y);
      if (i % 17 !== 0) continue;
      const head = { x: x + 13, y: y - 7 };
      for (const [index, actual] of path.slots(12, head).entries()) {
        const expected = path.at(TRAIN_LEAD + index * TRAIN_SPACING, head);
        assert.ok(Math.abs(actual.x - expected.x) < 1e-7);
        assert.ok(Math.abs(actual.y - expected.y) < 1e-7);
        assert.ok(Math.abs(actual.angle - expected.angle) < 1e-7);
      }
    }
  }
});
