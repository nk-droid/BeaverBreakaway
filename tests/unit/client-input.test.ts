import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { InputController, buildHintLabel } from '../../src/client/input/controller.ts';
import { KeyboardState, isTypingTarget, normalizeKey } from '../../src/client/input/keyboard.ts';
import {
  IDLE,
  JOYSTICK_DEAD_ZONE,
  joystickDirection,
  keyboardDirection,
  quantizeDirection,
  type HeldKeys,
} from '../../src/client/input/quantize.ts';
import { JoystickState, STICK_RADIUS } from '../../src/client/input/touch.ts';
import { DIRECTIONS_V1 } from '../../src/shared/contracts/directions.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';

const R = STICK_RADIUS;
const keys = (partial: Partial<HeldKeys>): HeldKeys => ({ up: false, down: false, left: false, right: false, ...partial });

/** Drags a fresh joystick from (200, 300) by the given offset and reads its direction. */
const drag = (dx: number, dy: number, radius = R): number => {
  const stick = new JoystickState(radius);
  stick.begin(7, 200, 300);
  stick.move(7, 200 + dx, 300 + dy);
  return stick.direction();
};

const COMBOS: [Partial<HeldKeys>, number, [number, number]][] = [
  [{ right: true }, Compass.E, [1, 0]],
  [{ right: true, down: true }, Compass.SE, [1, 1]],
  [{ down: true }, Compass.S, [0, 1]],
  [{ left: true, down: true }, Compass.SW, [-1, 1]],
  [{ left: true }, Compass.W, [-1, 0]],
  [{ left: true, up: true }, Compass.NW, [-1, -1]],
  [{ up: true }, Compass.N, [0, -1]],
  [{ right: true, up: true }, Compass.NE, [1, -1]],
];

describe('direction quantization', () => {
  it('maps the eight key combinations to the Compass indexes', () => {
    for (const [held, expected] of COMBOS) assert.equal(keyboardDirection(keys(held)), expected);
    assert.equal(keyboardDirection(keys({})), Compass.IDLE);
    assert.equal(IDLE, Compass.IDLE);
  });

  it('cancels opposite keys', () => {
    assert.equal(keyboardDirection(keys({ left: true, right: true })), IDLE);
    assert.equal(keyboardDirection(keys({ up: true, down: true })), IDLE);
    assert.equal(keyboardDirection(keys({ up: true, down: true, right: true })), Compass.E);
  });

  it('gives keyboard and joystick identical indexes for the same vector', () => {
    for (const [held, expected, [vx, vy]] of COMBOS) {
      assert.equal(drag(vx * R * 0.9, vy * R * 0.9), expected, `stick ${vx},${vy}`);
      assert.equal(drag(vx * R * 3, vy * R * 3), expected, `stick far ${vx},${vy}`);
      assert.equal(keyboardDirection(keys(held)), drag(vx * R, vy * R));
    }
  });

  it('agrees between paths for any vector outside the dead zone (property)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -500, max: 500, noNaN: true }),
        fc.double({ min: -500, max: 500, noNaN: true }),
        (dx, dy) => {
          fc.pre(Math.hypot(dx, dy) > JOYSTICK_DEAD_ZONE * R * 1.001);
          const keyboardPath = quantizeDirection(dx, dy, 0);
          assert.equal(drag(dx, dy), keyboardPath);
          assert.equal(joystickDirection(dx, dy, R), keyboardPath);
          assert.ok(keyboardPath >= 0 && keyboardPath < 256);
        }
      ),
      { numRuns: 2000 }
    );
  });

  it('maps the dead zone to idle', () => {
    assert.equal(drag(0, 0), IDLE);
    assert.equal(drag(R * JOYSTICK_DEAD_ZONE * 0.99, 0), IDLE);
    assert.equal(quantizeDirection(JOYSTICK_DEAD_ZONE, 0, JOYSTICK_DEAD_ZONE), IDLE, 'the boundary itself is idle');
    assert.equal(drag(0, -R * JOYSTICK_DEAD_ZONE * 0.7), IDLE);
    assert.equal(drag(R * JOYSTICK_DEAD_ZONE * 1.05, 0), Compass.E);
    assert.equal(quantizeDirection(Number.NaN, 1), IDLE);
    assert.equal(quantizeDirection(1, Number.POSITIVE_INFINITY), IDLE);
    assert.equal(quantizeDirection(0, 0), IDLE);
    assert.equal(joystickDirection(10, 0, 0), IDLE);
  });

  it('reaches all 256 indexes', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 256; i += 1) {
      const angle = (2 * Math.PI * i) / 256;
      const index = drag(Math.cos(angle) * R, Math.sin(angle) * R);
      assert.equal(index, i);
      seen.add(index);
    }
    assert.equal(seen.size, 256);
  });

  it('quantizes every committed table vector back to its own index', () => {
    DIRECTIONS_V1.forEach(([vx, vy], i) => assert.equal(quantizeDirection(vx, vy), i, `index ${i}`));
  });

  it('is scale invariant above the dead zone (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 255 }), fc.double({ min: 0.25, max: 40, noNaN: true }), (i, scale) => {
        const [vx, vy] = DIRECTIONS_V1[i] as readonly [number, number];
        assert.equal(quantizeDirection((vx / 128) * scale, (vy / 128) * scale, JOYSTICK_DEAD_ZONE), i);
      })
    );
  });
});

describe('keyboard state', () => {
  it('latches build once per press and clears on read', () => {
    const kb = new KeyboardState();
    assert.equal(kb.keyDown('Space'), true);
    assert.equal(kb.takeBuild(), true);
    assert.equal(kb.takeBuild(), false);
    assert.equal(kb.keyDown('Space', true), true, 'auto-repeat is still our key');
    assert.equal(kb.takeBuild(), false, 'auto-repeat does not rebuild');
    kb.keyUp('Space');
    kb.keyDown('KeyE');
    assert.equal(kb.takeBuild(), true);
  });

  it('tracks held movement keys and releases them', () => {
    const kb = new KeyboardState();
    kb.keyDown('KeyD');
    kb.keyDown('ArrowDown');
    assert.equal(kb.direction(), Compass.SE);
    kb.keyUp('KeyD');
    assert.equal(kb.direction(), Compass.S);
    kb.keyDown('KeyA');
    kb.clear();
    assert.equal(kb.direction(), IDLE);
    assert.equal(kb.keyDown('KeyQ'), false);
  });

  it('normalizes key codes from virtual keyboards', () => {
    assert.equal(normalizeKey('', 'W'), 'KeyW');
    assert.equal(normalizeKey('', ' '), 'Space');
    assert.equal(normalizeKey('Unidentified', 'ArrowLeft'), 'ArrowLeft');
    assert.equal(normalizeKey('KeyZ', 'w'), 'KeyZ', 'a physical code wins over the layout key');
  });
});

describe('joystick state', () => {
  it('tracks only its first pointer and resets on release', () => {
    const stick = new JoystickState(50);
    assert.equal(stick.begin(1, 10, 10), true);
    assert.equal(stick.begin(2, 90, 90), false);
    assert.equal(stick.move(2, 0, 0), false);
    stick.move(1, 10, 60);
    assert.equal(stick.direction(), Compass.S);
    assert.equal(stick.end(2), false);
    assert.equal(stick.end(1), true);
    assert.equal(stick.active, false);
    assert.equal(stick.direction(), IDLE);
  });

  it('clamps the knob to the stick radius without changing direction', () => {
    const stick = new JoystickState(40);
    stick.begin(1, 0, 0);
    stick.move(1, 300, 400);
    const knob = stick.knob();
    assert.ok(Math.abs(Math.hypot(knob.x, knob.y) - 40) < 1e-9);
    assert.equal(stick.direction(), quantizeDirection(300, 400));
  });
});

describe('input controller', () => {
  it('samples exactly the input frame shape', () => {
    const input = new InputController();
    input.setEnabled(true);
    const sample = input.sample();
    assert.deepEqual(Object.keys(sample).sort(), ['build', 'direction']);
    assert.deepEqual(sample, { direction: IDLE, build: false });
  });

  it('reports a build press in exactly one sample', () => {
    const input = new InputController();
    input.setEnabled(true);
    input.keyboard.keyDown('Space');
    input.pressBuild();
    assert.equal(input.sample().build, true);
    assert.equal(input.sample().build, false);
    input.pressBuild();
    assert.equal(input.sample().build, true);
    assert.equal(input.sample().build, false);
  });

  it('gives the same frame for the same vector from either device', () => {
    for (const [held, , [vx, vy]] of COMBOS) {
      const viaKeys = new InputController();
      viaKeys.setEnabled(true);
      if (held.up) viaKeys.keyboard.keyDown('KeyW');
      if (held.down) viaKeys.keyboard.keyDown('KeyS');
      if (held.left) viaKeys.keyboard.keyDown('KeyA');
      if (held.right) viaKeys.keyboard.keyDown('KeyD');
      viaKeys.keyboard.keyDown('KeyE');
      const viaTouch = new InputController();
      viaTouch.setEnabled(true);
      viaTouch.joystick.begin(3, 50, 50);
      viaTouch.joystick.move(3, 50 + vx * 40, 50 + vy * 40);
      viaTouch.pressBuild();
      assert.deepEqual(viaKeys.sample(), viaTouch.sample());
    }
  });

  it('lets a deflected stick override held keys', () => {
    const input = new InputController();
    input.setEnabled(true);
    input.keyboard.keyDown('ArrowLeft');
    input.joystick.begin(1, 0, 0);
    input.joystick.move(1, 0, 3);
    assert.equal(input.sample().direction, Compass.W, 'a stick inside its dead zone defers to keys');
    input.joystick.move(1, 0, 40);
    assert.equal(input.sample().direction, Compass.S);
  });

  it('is idle and drops presses while disabled', () => {
    const input = new InputController();
    input.keyboard.keyDown('KeyD');
    input.keyboard.keyDown('Space');
    input.pressBuild();
    assert.deepEqual(input.sample(), { direction: IDLE, build: false });
    input.setEnabled(true);
    input.keyboard.keyDown('KeyD');
    input.setEnabled(false);
    input.setEnabled(true);
    assert.deepEqual(input.sample(), { direction: IDLE, build: false }, 'disabling releases held keys');
  });

  it('publishes build hints with text labels', () => {
    const input = new InputController();
    const seen: string[] = [];
    const off = input.onBuildHint((hint) => seen.push(hint.kind));
    input.setBuildHint({ kind: 'ready', cost: 3 });
    off();
    input.setBuildHint({ kind: 'building' });
    assert.deepEqual(seen, ['ready']);
    assert.equal(input.buildHint.kind, 'building');
    // The button shows a cost beside a log icon; its accessible name says it in words.
    assert.deepEqual(buildHintLabel({ kind: 'ready', cost: 3 }), { label: 'Build', detail: '3', said: 'Bridge · 3 logs', icon: 'log' });
    assert.deepEqual(buildHintLabel({ kind: 'short', cost: 3, need: 1 }), { label: 'Build', detail: 'Need 1', said: 'Need 1 more log', icon: 'log' });
    assert.equal(buildHintLabel({ kind: 'short', cost: 5, need: 2 }).said, 'Need 2 more logs');
    assert.equal(buildHintLabel({ kind: 'building' }).label, 'Building');
    assert.deepEqual(buildHintLabel({ kind: 'none' }), { label: 'Build', detail: 'Find a marker', said: 'Find a bridge marker', icon: null });
  });
});

describe('keyboard focus rules', () => {
  type Fake = { tagName: string; attrs?: Record<string, string>; editable?: boolean; parent?: Fake | null };
  const el = (fake: Fake): Element =>
    ({
      tagName: fake.tagName,
      getAttribute: (name: string) => fake.attrs?.[name] ?? null,
      hasAttribute: (name: string) => fake.attrs !== undefined && name in fake.attrs,
      isContentEditable: fake.editable ?? false,
      get parentElement() {
        return fake.parent ? el(fake.parent) : null;
      },
    }) as unknown as Element;

  it('treats form fields, editable regions, menus and open dialogs as typing targets', () => {
    assert.equal(isTypingTarget(el({ tagName: 'INPUT' })), true, 'default text input');
    assert.equal(isTypingTarget(el({ tagName: 'INPUT', attrs: { type: 'search' } })), true);
    assert.equal(isTypingTarget(el({ tagName: 'TEXTAREA' })), true);
    assert.equal(isTypingTarget(el({ tagName: 'SELECT' })), true);
    assert.equal(isTypingTarget(el({ tagName: 'DIV', editable: true })), true);
    assert.equal(isTypingTarget(el({ tagName: 'BUTTON', parent: { tagName: 'UL', attrs: { role: 'menu' } } })), true);
    assert.equal(isTypingTarget(el({ tagName: 'LABEL', parent: { tagName: 'DIALOG', attrs: { open: '' } } })), true);
  });

  it('lets play keys through elsewhere', () => {
    assert.equal(isTypingTarget(null), false);
    assert.equal(isTypingTarget(el({ tagName: 'DIV', parent: { tagName: 'MAIN' } })), false);
    assert.equal(isTypingTarget(el({ tagName: 'BUTTON' })), false);
    assert.equal(isTypingTarget(el({ tagName: 'INPUT', attrs: { type: 'checkbox' } })), false);
    assert.equal(isTypingTarget(el({ tagName: 'DIALOG' })), false, 'a closed dialog');
  });
});
