import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { InputController } from '../../src/client/input/controller.ts';
import { PAD_CELLS, PAD_CENTRE, PadState, cellAt, padCellDirection, padCellFor } from '../../src/client/input/pad.ts';
import { IDLE } from '../../src/client/input/quantize.ts';
import { DIRECTIONS_V1 } from '../../src/shared/contracts/directions.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import {
  FULL_VIEW_FIELD,
  TABLET_MIN_SIDE,
  ZOOMED_MAX_ASPECT,
  controlScheme,
  deviceClass,
  playLayout,
  type ControlScheme,
  type DeviceClass,
} from '../../src/client/shell/device.ts';

describe('device classes (D-036)', () => {
  it('a fine primary pointer is a desktop whatever its size, hybrid touch laptops included', () => {
    assert.equal(deviceClass({ coarse: false, width: 1440, height: 900 }), 'desktop');
    assert.equal(deviceClass({ coarse: false, width: 390, height: 844 }), 'desktop');
  });

  it('a coarse pointer is a phone below a 600 px shorter side and a tablet from 600', () => {
    for (const [width, height] of [[360, 740], [390, 844], [844, 390]] as const) {
      assert.equal(deviceClass({ coarse: true, width, height }), 'phone', `${width}x${height}`);
    }
    for (const [width, height] of [[768, 1024], [820, 1180], [1024, 768], [1180, 820]] as const) {
      assert.equal(deviceClass({ coarse: true, width, height }), 'tablet', `${width}x${height}`);
    }
    assert.equal(deviceClass({ coarse: true, width: TABLET_MIN_SIDE - 1, height: 1000 }), 'phone');
    assert.equal(deviceClass({ coarse: true, width: 1000, height: TABLET_MIN_SIDE }), 'tablet');
  });

  it('rotating a device never changes its class', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.integer({ min: 200, max: 3000 }), fc.integer({ min: 200, max: 3000 }), (coarse, w, h) => {
        assert.equal(deviceClass({ coarse, width: w, height: h }), deviceClass({ coarse, width: h, height: w }));
      }),
    );
  });
});

describe('control scheme', () => {
  it('automatic gives touch devices the joystick and desktops the pad', () => {
    assert.equal(controlScheme('phone', 'auto', null), 'joystick');
    assert.equal(controlScheme('tablet', 'auto', null), 'joystick');
    assert.equal(controlScheme('desktop', 'auto', null), 'pad');
  });

  it('the setting overrides the device', () => {
    assert.equal(controlScheme('desktop', 'joystick', null), 'joystick');
    assert.equal(controlScheme('phone', 'pad', null), 'pad');
    assert.equal(controlScheme('tablet', 'pad', null), 'pad');
  });

  it('the URL override beats both, including the older touch=1|0 spelling', () => {
    for (const value of ['touch', 'joystick', '1']) assert.equal(controlScheme('desktop', 'pad', value), 'joystick');
    for (const value of ['pad', 'buttons', '0']) assert.equal(controlScheme('phone', 'joystick', value), 'pad');
    assert.equal(controlScheme('phone', 'auto', 'nonsense'), 'joystick');
  });
});

const layoutAt = (width: number, height: number, device: DeviceClass, scheme: ControlScheme = device === 'desktop' ? 'pad' : 'joystick') =>
  playLayout({ width, height, device, scheme });

describe('play layout', () => {
  const expected: [DeviceClass, number, number, 'side' | 'below'][] = [
    ['phone', 360, 740, 'below'],
    ['phone', 390, 844, 'below'],
    ['phone', 844, 390, 'side'],
    ['tablet', 768, 1024, 'below'],
    ['tablet', 820, 1180, 'below'],
    ['tablet', 1024, 768, 'side'],
    ['tablet', 1180, 820, 'side'],
    ['desktop', 1024, 700, 'side'],
    ['desktop', 1280, 800, 'side'],
    ['desktop', 1440, 900, 'side'],
    ['desktop', 1920, 1080, 'side'],
  ];

  it('portrait puts controls below the field and landscape beside it at every target size', () => {
    for (const [device, width, height, arrange] of expected) {
      assert.equal(layoutAt(width, height, device).arrange, arrange, `${device} ${width}x${height}`);
    }
  });

  it('the field and its controls always fit the viewport', () => {
    for (const [device, width, height] of expected) {
      const layout = layoutAt(width, height, device);
      if (layout.arrange === 'side') {
        assert.ok(layout.fieldWidth + 2 * layout.controls <= width, `${width}x${height} width`);
        assert.ok(layout.hud + layout.fieldHeight <= height, `${width}x${height} height`);
      } else {
        assert.ok(layout.fieldWidth <= width, `${width}x${height} width`);
        assert.ok(layout.hud + layout.fieldHeight + layout.controls <= height, `${width}x${height} height`);
      }
    }
  });

  it('fields big enough for the whole world stay square; smaller ones zoom (D-039)', () => {
    for (const [device, width, height] of expected) {
      const layout = layoutAt(width, height, device);
      assert.equal(layout.zoomed, layout.field < FULL_VIEW_FIELD, `${device} ${width}x${height}`);
      if (!layout.zoomed) assert.ok(layout.fieldWidth === layout.field && layout.fieldHeight === layout.field, `${width}x${height} square`);
    }
    for (const [device, width, height] of [['phone', 360, 740], ['phone', 390, 844], ['phone', 844, 390]] as const) {
      assert.equal(layoutAt(width, height, device).zoomed, true, `${width}x${height} phones zoom`);
    }
    for (const [device, width, height] of [['tablet', 768, 1024], ['tablet', 820, 1180], ['desktop', 1440, 900]] as const) {
      assert.equal(layoutAt(width, height, device).zoomed, false, `${width}x${height} keeps the whole world`);
    }
  });

  it('a zoomed phone field grows taller in portrait and wider in landscape, leaving the controls their room', () => {
    const portrait = layoutAt(390, 844, 'phone');
    assert.equal(portrait.fieldWidth, portrait.field);
    assert.ok(portrait.fieldHeight > portrait.field * 1.3, `portrait ${portrait.fieldWidth}x${portrait.fieldHeight}`);
    assert.ok(portrait.controls >= 204, `the band holds the tools and Build (${portrait.controls})`);
    const small = layoutAt(360, 740, 'phone');
    assert.ok(small.fieldHeight > small.field && small.controls >= 204, `360x740: ${small.fieldWidth}x${small.fieldHeight}, band ${small.controls}`);
    const landscape = layoutAt(844, 390, 'phone');
    assert.equal(landscape.fieldHeight, landscape.field);
    assert.ok(landscape.fieldWidth > landscape.field * 1.3, `landscape ${landscape.fieldWidth}x${landscape.fieldHeight}`);
    assert.ok(landscape.controls >= 200, `columns hold the stick, tools and Build (${landscape.controls})`);
  });

  it('desktop side columns are wide enough for the pad (about 180 px or more)', () => {
    for (const [device, width, height] of expected) {
      if (device !== 'desktop') continue;
      const layout = layoutAt(width, height, device);
      assert.ok(layout.controls >= 180, `${width}x${height}: ${layout.controls}`);
    }
  });

  it('a narrow desktop window moves the pad and Build below the field', () => {
    assert.equal(layoutAt(700, 800, 'desktop').arrange, 'below');
    assert.equal(layoutAt(560, 900, 'desktop').arrange, 'below');
  });

  it('is pure, never smaller than the minimum field, and fits whenever the window allows', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 320, max: 2560 }),
        fc.integer({ min: 320, max: 1600 }),
        fc.constantFrom<DeviceClass>('phone', 'tablet', 'desktop'),
        fc.constantFrom<ControlScheme>('joystick', 'pad'),
        (width, height, device, scheme) => {
          const layout = playLayout({ width, height, device, scheme });
          assert.ok(layout.field >= 120);
          assert.ok(layout.controls >= 0);
          const other = playLayout({ width, height, device, scheme });
          assert.deepEqual(other, layout, 'pure');
          assert.equal(Math.min(layout.fieldWidth, layout.fieldHeight), layout.field, 'field is the short side');
          assert.ok(Math.max(layout.fieldWidth, layout.fieldHeight) <= Math.floor(layout.field * ZOOMED_MAX_ASPECT));
          if (!layout.zoomed) assert.equal(layout.fieldWidth, layout.fieldHeight, 'square when not zoomed');
          if (layout.field === 120) return;
          if (layout.arrange === 'side') {
            assert.ok(layout.fieldWidth + 2 * layout.controls <= width);
            assert.ok(layout.hud + layout.fieldHeight <= height);
          } else {
            assert.ok(layout.fieldWidth <= width);
            assert.ok(layout.hud + layout.fieldHeight + layout.controls <= height);
          }
        },
      ),
    );
  });
});

describe('movement pad', () => {
  it('each outer cell gives its Compass index and the centre stops', () => {
    const expected = [Compass.NW, Compass.N, Compass.NE, Compass.W, IDLE, Compass.E, Compass.SW, Compass.S, Compass.SE];
    for (let cell = 0; cell < 9; cell++) assert.equal(padCellDirection(cell), expected[cell], `cell ${cell}`);
    assert.equal(padCellDirection(PAD_CENTRE), IDLE);
    assert.equal(padCellDirection(42), IDLE);
  });

  it('cell vectors agree with the direction table', () => {
    for (let cell = 0; cell < 9; cell++) {
      if (cell === PAD_CENTRE) continue;
      const vector = DIRECTIONS_V1[padCellDirection(cell)];
      assert.ok(vector);
      const [dx, dy] = PAD_CELLS[cell]!;
      assert.equal(Math.sign(vector[0]), dx);
      assert.equal(Math.sign(vector[1]), dy);
    }
  });

  it('padCellFor inverts padCellDirection for the eight directions', () => {
    for (let cell = 0; cell < 9; cell++) {
      if (cell === PAD_CENTRE) continue;
      assert.equal(padCellFor(padCellDirection(cell)), cell);
    }
    assert.equal(padCellFor(IDLE), -1);
  });

  it('cellAt maps points to the 3 x 3 grid and clamps drags past the edge', () => {
    const rect = { left: 100, top: 200, width: 180, height: 180 };
    assert.equal(cellAt(110, 210, rect), 0);
    assert.equal(cellAt(190, 210, rect), 1);
    assert.equal(cellAt(190, 290, rect), PAD_CENTRE);
    assert.equal(cellAt(270, 370, rect), 8);
    assert.equal(cellAt(500, 290, rect), 5);
    assert.equal(cellAt(-50, -50, rect), 0);
    assert.equal(cellAt(190, 9999, rect), 7);
  });

  it('press, slide and release: one pointer drives it and release stops', () => {
    const pad = new PadState();
    assert.equal(pad.direction(), IDLE);
    assert.ok(pad.press(1, 1));
    assert.equal(pad.direction(), Compass.N);
    assert.ok(!pad.press(2, 5), 'a second pointer is ignored');
    assert.ok(!pad.move(2, 5));
    assert.ok(pad.move(1, 5));
    assert.equal(pad.direction(), Compass.E);
    assert.ok(!pad.move(1, 5), 'staying in a cell is not a change');
    assert.ok(pad.move(1, PAD_CENTRE));
    assert.equal(pad.direction(), IDLE);
    assert.ok(pad.active);
    assert.ok(!pad.release(2));
    assert.ok(pad.release(1));
    assert.ok(!pad.active);
    assert.equal(pad.activeCell, null);
    assert.equal(pad.direction(), IDLE);
  });
});

describe('input controller with the pad', () => {
  it('a held pad button beats the keys, its centre stops, and releasing hands back to the keys', () => {
    const input = new InputController();
    input.setEnabled(true);
    input.keyboard.keyDown('ArrowLeft');
    assert.equal(input.sample().direction, Compass.W);
    input.pad.press(1, 1);
    assert.equal(input.sample().direction, Compass.N);
    input.pad.move(1, PAD_CENTRE);
    assert.equal(input.sample().direction, IDLE);
    input.pad.release(1);
    assert.equal(input.sample().direction, Compass.W);
  });

  it('the stick beats a held pad button while deflected', () => {
    const input = new InputController();
    input.setEnabled(true);
    input.pad.press(1, 7);
    input.joystick.begin(2, 100, 100);
    input.joystick.move(2, 160, 100);
    assert.equal(input.sample().direction, Compass.E);
    input.joystick.end(2);
    assert.equal(input.sample().direction, Compass.S);
  });

  it('reset releases the pad and notifies change listeners', () => {
    const input = new InputController();
    input.setEnabled(true);
    let changes = 0;
    const off = input.onChange(() => changes++);
    input.pad.press(1, 3);
    input.reset();
    assert.ok(!input.pad.active);
    assert.equal(input.sample().direction, IDLE);
    assert.equal(changes, 1);
    off();
    input.reset();
    assert.equal(changes, 1);
  });

  it('a disabled controller reports no direction from the pad', () => {
    const input = new InputController();
    input.pad.press(1, 2);
    assert.equal(input.sample().direction, IDLE);
  });
});
