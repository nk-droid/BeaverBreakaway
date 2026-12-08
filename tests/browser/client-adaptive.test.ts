/**
 * Adaptive play screen (D-036), run by `npm run test:browser`.
 *
 * Each device class plays a practice round in its own browser context
 * (phones and tablets with `hasTouch` and `isMobile`, so `(pointer: coarse)`
 * matches; desktops with a mouse) and is resized through that class's target
 * sizes mid-round. At every size: no page scroll, the whole field in view
 * (square, or longer along the free axis when the camera zooms, D-039), the right control set with large enough targets, and the round
 * still running. The controls are driven for real and read back from the
 * live transcript as Compass indexes (0 east, 64 south, 128 west, 192
 * north, 256 idle).
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `system Chrome not found at ${CHROME}`;

const E = 0;
const W = 128;
const N = 192;
const IDLE = 256;

type Kind = 'phone' | 'tablet' | 'desktop';
type Size = { width: number; height: number };
const size = (width: number, height: number): Size => ({ width, height });



let harness: ChildProcess | null = null;
let base = '';
let browser: Browser | null = null;

const startHarness = async (): Promise<void> => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', 'scripts/preview-challenge.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  harness = child;
  base = await new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`harness did not start:\n${out}`)), 20_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /http:\/\/localhost:(\d+)\/splash\.html/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve(`http://localhost:${match[1]}`);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`harness exited (${code}):\n${out}`));
    });
  });
};

const stopHarness = async (): Promise<void> => {
  const child = harness;
  harness = null;
  if (!child?.pid || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  process.kill(child.pid, 'SIGTERM');
  await exited;
};

type Round = { context: BrowserContext; page: Page; errors: string[] };

/** Opens the game as a logged-out visitor (practice) and starts a round. */
const startRound = async (kind: Kind, first: Size, options: { query?: string; controls?: string } = {}): Promise<Round> => {
  if (!browser) throw new Error('no browser');
  const touch = kind !== 'desktop';
  const context = await browser.newContext({ viewport: first, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch });
  await context.addCookies([{ name: 'u', value: 'none', url: base }]);
  await context.addInitScript((controls) => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: true, helpSeen: true, controls }));
    } catch {
      // Storage unavailable: defaults apply.
    }
  }, options.controls ?? 'auto');
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/game.html${options.query ?? ''}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  // Logged out, the main button races live as a guest (D-046); practice is the Practice tile.
  await page.click('.launch-more .launch-tile:has-text("Practice")');
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 15_000 });
  await page.waitForTimeout(300);
  return { context, page, errors };
};

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Snapshot = {
  screen: string;
  device: string;
  controls: string;
  controlOpacity: number;
  arrange: string;
  zoomed: boolean;
  scrollW: number;
  scrollH: number;
  innerW: number;
  innerH: number;
  field: Box;
  build: Box | null;
  stick: Box | null;
  stickBase: Box | null;
  pad: Box | null;
  padCells: Box[];
  hud: Box;
  tick: number;
  canvas: number;
};

const snapshot = (page: Page): Promise<Snapshot> =>
  page.evaluate(() => {
    const box = (el: Element | null): Box | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const play = document.querySelector<HTMLElement>('.play');
    const g = globalThis as unknown as { __bbRuntime: { driver: { game: { state: { tick: number } } } }; __bbCanvasSize(): number };
    const root = document.scrollingElement ?? document.documentElement;
    return {
      screen: document.getElementById('app')?.dataset.screen ?? '',
      device: play?.dataset.device ?? '',
      controls: play?.dataset.controls ?? '',
      controlOpacity: Number(getComputedStyle(document.querySelector('.play-left') ?? play!).opacity),
      arrange: play?.dataset.arrange ?? '',
      zoomed: play?.dataset.zoomed === 'true',
      scrollW: root.scrollWidth,
      scrollH: root.scrollHeight,
      innerW: innerWidth,
      innerH: innerHeight,
      field: box(document.querySelector('.play-field'))!,
      build: box(document.querySelector('.build-btn'))!,
      stick: box(document.querySelector('.stick-zone')),
      stickBase: box(document.querySelector('.stick-base')),
      pad: box(document.querySelector('.move-pad')),
      padCells: [...document.querySelectorAll('.pad-cell')].map((el) => box(el)!),
      hud: box(document.querySelector('.play-hud'))!,
      tick: g.__bbRuntime.driver.game.state.tick,
      canvas: g.__bbCanvasSize(),
    };
  });

const inside = (b: Box, s: Snapshot): boolean => b.left >= -0.5 && b.top >= -0.5 && b.right <= s.innerW + 0.5 && b.bottom <= s.innerH + 0.5;
const overlaps = (a: Box, b: Box): boolean => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;

/** Shared layout checks at one size. */
const checkLayout = (s: Snapshot, kind: Kind, label: string): void => {
  assert.equal(s.screen, 'Playing', `${label}: still playing`);
  assert.equal(s.device, kind, `${label}: device class`);
  assert.equal(s.arrange, kind === 'desktop' ? 'side' : 'overlay', `${label}: arrangement`);
  assert.ok(s.scrollW <= s.innerW && s.scrollH <= s.innerH, `${label}: no page scroll`);
  assert.ok(inside(s.field, s), `${label}: the whole field is visible`);
  if (kind === 'desktop') {
    assert.equal(s.controls, 'keyboard');
    assert.equal(s.build, null);
    assert.equal(s.stick, null);
    assert.equal(s.pad, null);
    assert.equal(s.padCells.length, 0);
    assert.ok(s.field.top >= s.hud.bottom - 0.5);
    assert.ok(Math.abs(s.field.width - s.field.height) <= 1);
  } else {
    assert.ok(Math.abs(s.field.width - s.innerW) <= 1 && Math.abs(s.field.height - s.innerH) <= 1, `${label}: map fills screen`);
    assert.ok(Math.abs(s.field.left) <= 1 && Math.abs(s.field.top) <= 1);
    assert.equal(s.controls, 'joystick');
    assert.equal(s.pad, null);
    assert.ok(s.stick && inside(s.stick, s) && overlaps(s.stick, s.field));
    assert.equal(s.build, null, `${label}: joystick integrates build`);
    assert.ok(Math.abs((s.stick.left + s.stick.right) / 2 - s.innerW / 2) <= 1, `${label}: bottom-centred joystick`);
    assert.ok(s.controlOpacity > 0 && s.controlOpacity <= 0.2, `${label}: controls are faint`);
    assert.ok(s.stickBase && inside(s.stickBase, s), `${label}: idle stick on screen`);
    const min = kind === 'tablet' ? 64 : 44;
    assert.ok(s.stick.width >= min && s.stick.height >= min);
  }
};

/** Two rendered frames: ResizeObserver callbacks for the last resize have run (even on a loaded machine). */
const settled = (page: Page): Promise<unknown> =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

/** Resizes through the sizes and checks each; the round must keep running without resetting. */
const walkSizes = async (page: Page, kind: Kind, sizes: Size[]): Promise<void> => {
  let previous = await snapshot(page);
  for (const next of sizes) {
    await page.setViewportSize(next);
    await page.waitForTimeout(350);
    await settled(page);
    const s = await snapshot(page);
    checkLayout(s, kind, `${next.width}x${next.height}`);
    assert.ok(s.tick > previous.tick, `${next.width}x${next.height}: the round kept running (${previous.tick} -> ${s.tick})`);
    previous = s;
  }
};

const frameCount = (page: Page): Promise<number> =>
  page.evaluate(() => (globalThis as unknown as { __bbRuntime: { driver: { frames: unknown[] } } }).__bbRuntime.driver.frames.length);

type Frame = { direction: number; build: boolean };
const framesSince = (page: Page, from: number): Promise<Frame[]> =>
  page.evaluate(
    (start) => (globalThis as unknown as { __bbRuntime: { driver: { frames: Frame[] } } }).__bbRuntime.driver.frames.slice(start),
    from
  );

/** Waits, then asserts the latest samples all read `want`. */
const expectDirection = async (page: Page, want: number, label: string): Promise<void> => {
  await page.waitForTimeout(550);
  const frames = await page.evaluate(() => (globalThis as unknown as { __bbRuntime: { driver: { frames: Frame[] } } }).__bbRuntime.driver.frames.slice(-3));
  assert.equal(frames.length, 3, `${label}: samples recorded`);
  assert.deepEqual(
    frames.map((f) => f.direction),
    [want, want, want],
    `${label}: latest samples read ${want}`
  );
};

const expectBuild = async (page: Page, from: number, label: string): Promise<void> => {
  await page.waitForTimeout(350);
  const frames = await framesSince(page, from);
  assert.equal(frames.filter((f) => f.build).length, 1, `${label}: exactly one build sample`);
};

const centre = (b: Box): { x: number; y: number } => ({ x: b.left + b.width / 2, y: b.top + b.height / 2 });


describe('adaptive play screen (D-036)', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('phones: faint controls overlay a full-screen map at every size, through rotation', async () => {
    const { context, page, errors } = await startRound('phone', size(360, 740));
    try {
      checkLayout(await snapshot(page), 'phone', '360x740');
      await walkSizes(page, 'phone', [size(390, 844), size(844, 390), size(360, 740)]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('tablets: centred joystick steers, double-taps build, and survives rotation', async () => {
    const { context, page, errors } = await startRound('tablet', size(768, 1024));
    try {
      checkLayout(await snapshot(page), 'tablet', '768x1024');
      await walkSizes(page, 'tablet', [size(1024, 768), size(820, 1180)]);

      // Rotate 820 x 1180 -> 1180 x 820 mid-round: below -> side, same round.
      const portrait = await snapshot(page);
      assert.equal(portrait.arrange, 'overlay');
      await page.setViewportSize(size(1180, 820));
      await page.waitForTimeout(400);
      await settled(page);
      const landscape = await snapshot(page);
      checkLayout(landscape, 'tablet', '1180x820');
      assert.equal(landscape.arrange, 'overlay');
      assert.ok(landscape.tick > portrait.tick, 'rotation did not reset the round');
      assert.notEqual(landscape.canvas, portrait.canvas, 'the canvas followed the new field size');

      // A real touch drag on the stick (CDP touch events give pointerType touch).
      const cdp = await context.newCDPSession(page);
      const zone = landscape.stick!;
      const start = { x: zone.left + zone.width / 2, y: zone.top + zone.height * 0.6 };
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
      await touch('touchStart', start.x, start.y);
      for (let step = 1; step <= 4; step++) await touch('touchMove', start.x + step * 15, start.y);
      assert.equal(await page.getAttribute('.stick-zone', 'data-active'), 'true', 'the stick shows it is held');
      await expectDirection(page, E, 'stick dragged east');
      for (let step = 1; step <= 4; step++) await touch('touchMove', start.x + 60 - step * 15, start.y - step * 15);
      await expectDirection(page, N, 'stick slid north');
      await touch('touchEnd', start.x, start.y - 60);
      await expectDirection(page, IDLE, 'stick released');

      // A single tap is safe; a deliberate pair produces one build sample.
      const build = centre(landscape.stick!);
      const single = await frameCount(page);
      await page.touchscreen.tap(build.x, build.y);
      await page.waitForTimeout(400);
      assert.equal((await framesSince(page, single)).filter((f) => f.build).length, 0);
      const from = await frameCount(page);
      await page.touchscreen.tap(build.x, build.y);
      await page.touchscreen.tap(build.x, build.y);
      await expectBuild(page, from, 'tablet double-tap');
      assert.equal((await snapshot(page)).screen, 'Playing');

      await walkSizes(page, 'tablet', [size(820, 1180), size(768, 1024)]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('a cancelled drag cannot build, and the integrated joystick supports keyboard activation', async () => {
    const { context, page, errors } = await startRound('phone', size(390, 844));
    try {
      const zone = await page.locator('.stick-zone').boundingBox();
      assert.ok(zone);
      const x = zone.x + zone.width / 2, y = zone.y + zone.height / 2;
      const cdp = await context.newCDPSession(page);
      const from = await frameCount(page);
      await page.touchscreen.tap(x, y);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 45, y, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(400);
      assert.equal((await framesSince(page, from)).filter((f) => f.build).length, 0);
      const moveCost = await page.evaluate(async () => {
        const zone = document.querySelector<HTMLElement>('.stick-zone')!;
        const rect = zone.getBoundingClientRect();
        const getRect = zone.getBoundingClientRect.bind(zone);
        let reads = 0;
        zone.getBoundingClientRect = () => { reads++; return getRect(); };
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        const dispatch = (type: string, dx: number): void => { zone.dispatchEvent(new PointerEvent(type, { pointerId: 197, pointerType: 'touch', clientX: x + dx, clientY: y, bubbles: true, cancelable: true })); };
        dispatch('pointerdown', 0);
        for (let i = 1; i <= 40; i++) dispatch('pointermove', i * 1.5);
        const direction = (globalThis as unknown as { __bbRuntime: { session: { input: { currentDirection(): number } } } }).__bbRuntime.session.input.currentDirection();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const knob = getComputedStyle(zone.querySelector('.stick-knob')!).transform;
        dispatch('pointercancel', 60);
        zone.getBoundingClientRect = getRect;
        return { reads, direction, knob };
      });
      assert.equal(moveCost.reads, 1, 'layout measured on pointer-down, not on 40 movement events');
      assert.equal(moveCost.direction, E, 'direction updates immediately before the visual frame');
      assert.notEqual(moveCost.knob, 'none');
      const keyboardFrom = await frameCount(page);
      await page.locator('.stick-zone').focus();
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await expectBuild(page, keyboardFrom, 'accessible joystick activation');
      await page.setViewportSize(size(844, 390));
      await settled(page);
      await page.click('.pause-btn');
      assert.equal(await page.getAttribute('.play', 'data-paused'), 'true');
      await page.click('.pause-card button');
      assert.equal(await page.getAttribute('.play', 'data-paused'), 'false');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  it('a joystick double-tap actually spends logs and opens a bridge on a legal mobile route', async () => {
    const { context, page, errors } = await startRound('phone', size(390, 844), { query: '?autopilot=1' });
    try {
      await page.evaluate(() => {
        type Input = { sample(): { direction: number; build: boolean }; setEnabled(enabled: boolean): void; buildHint: { kind: string } };
        const r = (globalThis as unknown as { __bbRuntime: { session: { input: Input }; driver: { input(): { direction: number; build: boolean } } } }).__bbRuntime;
        const route = r.driver.input;
        r.session.input.setEnabled(true);
        // The normal legal route gathers logs; only the human gesture can build.
        r.driver.input = () => {
          const auto = route();
          const manual = r.session.input.sample();
          return { direction: r.session.input.buildHint.kind === 'ready' ? 256 : auto.direction, build: manual.build };
        };
      });
      await page.waitForSelector('.stick-zone[data-build="ready"]', { timeout: 35_000 });
      const before = await page.evaluate(() => {
        const r = (globalThis as unknown as { __bbRuntime: { driver: { frames: unknown[]; game: { state: { spent: string[]; carried: string[] } } } } }).__bbRuntime;
        return { spent: r.driver.game.state.spent.length, carried: r.driver.game.state.carried.length, samples: r.driver.frames.length };
      });
      assert.ok(before.carried >= 3);
      const zone = await page.locator('.stick-zone').boundingBox();
      assert.ok(zone);
      const x = zone.x + zone.width / 2, y = zone.y + zone.height / 2;
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(400);
      assert.equal((await framesSince(page, before.samples)).filter((f) => f.build).length, 0);
      const from = await frameCount(page);
      await page.touchscreen.tap(x, y);
      await page.touchscreen.tap(x, y);
      await page.waitForFunction(() => {
        const r = (globalThis as unknown as { __bbRuntime: { driver: { game: { state: { bridges: Record<string, string> } } } } }).__bbRuntime;
        return Object.values(r.driver.game.state.bridges).includes('OPEN');
      }, null, { timeout: 3000 });
      await expectBuild(page, from, 'bridge gesture');
      const spent = await page.evaluate(() => (globalThis as unknown as { __bbRuntime: { driver: { game: { state: { spent: string[] } } } } }).__bbRuntime.driver.game.state.spent.length);
      assert.equal(spent - before.spent, 3);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  it('desktops: no visible movement/build controls, keyboard works through resize and full screen', async () => {
    const { context, page, errors } = await startRound('desktop', size(1280, 800));
    try {
      checkLayout(await snapshot(page), 'desktop', '1280x800');
      assert.equal(await page.locator('.key-hints, .build-btn, .move-pad, .stick-zone').count(), 0);
      for (const [key, direction] of [['ArrowLeft', W], ['w', N], ['d', E]] as const) {
        await page.keyboard.down(key);
        await expectDirection(page, direction, key);
        await page.keyboard.up(key);
        await expectDirection(page, IDLE, `${key} released`);
      }
      for (const key of ['Space', 'KeyE']) {
        const from = await frameCount(page);
        await page.keyboard.press(key);
        await expectBuild(page, from, key);
      }
      await walkSizes(page, 'desktop', [size(1024, 700), size(1920, 1080), size(700, 800)]);
      await page.click('.play-field');
      await page.evaluate(() => document.documentElement.requestFullscreen());
      assert.ok(await page.evaluate(() => !!document.fullscreenElement));
      assert.equal(await page.locator('.key-hints, .build-btn, .move-pad, .stick-zone').count(), 0);
      await page.evaluate(() => document.exitFullscreen());
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  it('the Controls setting gives a phone the pad (by touch) while desktop always stays keyboard-only', async () => {
    const phone = await startRound('phone', size(390, 844), { controls: 'pad' });
    try {
      const s = await snapshot(phone.page);
      assert.equal(s.controls, 'pad');
      assert.equal(s.stick, null);
      for (const cell of s.padCells) assert.ok(cell.width >= 44 && cell.height >= 44, 'touch-sized pad cells');
      assert.ok(inside(s.pad!, s) && s.scrollH <= s.innerH, 'pad fits without scrolling');
      const cdp = await phone.context.newCDPSession(phone.page);
      const west = centre(s.padCells[3]!);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: west.x, y: west.y, id: 1 }] });
      await expectDirection(phone.page, W, 'pad west by touch');
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expectDirection(phone.page, IDLE, 'pad touch released');
      assert.deepEqual(phone.errors, []);
    } finally {
      await phone.context.close();
    }
    const desktop = await startRound('desktop', size(1280, 800), { query: '?controls=touch' });
    try {
      const s = await snapshot(desktop.page);
      assert.equal(s.device, 'desktop');
      assert.equal(s.controls, 'keyboard');
      assert.equal(s.pad, null);
      assert.equal(s.stick, null);
      assert.equal(s.build, null);
      assert.deepEqual(desktop.errors, []);
    } finally {
      await desktop.context.close();
    }
  });

  it('the HUD items never overlap on narrow phones, in practice and ranked, even with the widest values', async () => {
    if (!browser) throw new Error('no browser');
    const run = Date.now().toString(36);
    // 430 x 932 is the narrowest common phone that still shows the mode word.
    for (const [width, height] of [[320, 640], [360, 740], [390, 844], [430, 932]] as const) {
      for (const mode of ['practice', 'ranked'] as const) {
        const label = `${width}x${height} ${mode}`;
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
        try {
          // A signed-in visitor plays ranked; a logged-out one practises.
          await context.addCookies([{ name: 'u', value: mode === 'ranked' ? `hud${width}${run}` : 'none', url: base }]);
          await context.addInitScript(() => {
            try {
              localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: true, helpSeen: true }));
            } catch {
              // Storage unavailable: defaults apply.
            }
          });
          const page = await context.newPage();
          // ranked=solo keeps the solo ranked round (live races have their own HUD checks).
          await page.goto(`${base}/game.html?ranked=solo`, { waitUntil: 'networkidle' });
          await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
          await page.click('.launch-play');
          await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 15_000 });
          assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), mode, `${label}: mode`);
          // As the round shows it now, then with the widest values it can show (measured before the next HUD update).
          for (const stress of [false, true]) {
            const hud = await page.evaluate((wide) => {
              if (wide) {
                const set = (stat: string, text: string, data: Record<string, string>): void => {
                  const el = document.querySelector<HTMLElement>(`.hud-stat[data-stat="${stat}"]`)!;
                  el.querySelector('.hud-value')!.textContent = text;
                  Object.assign(el.dataset, data);
                };
                set('time', '0:09', { warn: 'true' });
                set('banked', '188', {});
                set('carried', '12/12', { full: 'true' });
              }
              const box = (sel: string) => {
                const r = document.querySelector(sel)!.getBoundingClientRect();
                return { sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
              };
              const items = ['.hud-stat[data-stat="time"]', '.hud-stat[data-stat="banked"]', '.hud-stat[data-stat="carried"]', '.play-hud .mode-badge', '.play-hud .sound-toggle'].map(box);
              return { items, hud: box('.play-hud'), badge: document.querySelector('.play-hud .mode-badge')!.textContent ?? '' };
            }, stress);
            const tag = `${label}${stress ? ' (widest values)' : ''}`;
            for (let i = 0; i < hud.items.length; i += 1) {
              const a = hud.items[i]!;
              assert.ok(a.left >= hud.hud.left - 0.5 && a.right <= hud.hud.right + 0.5 && a.top >= hud.hud.top - 0.5 && a.bottom <= hud.hud.bottom + 0.5, `${tag}: ${a.sel} inside the HUD`);
              for (const b of hud.items.slice(i + 1)) {
                assert.ok(a.right <= b.left + 0.5 || b.right <= a.left + 0.5, `${tag}: ${a.sel} (${a.left.toFixed(0)}-${a.right.toFixed(0)}) clear of ${b.sel} (${b.left.toFixed(0)}-${b.right.toFixed(0)})`);
              }
            }
            const sound = hud.items[4]!;
            assert.ok(sound.width >= 44 && sound.height >= 44, `${tag}: sound button ${sound.width}x${sound.height} >= 44`);
            assert.match(hud.badge, mode === 'ranked' ? /Ranked/i : /Practice/i, `${tag}: the badge still names the mode for screen readers`);
          }
        } finally {
          await context.close();
        }
      }
    }
  });
});
