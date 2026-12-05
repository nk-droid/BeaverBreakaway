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

const EXPECTED: Record<string, 'side' | 'below'> = {
  '360x740': 'below',
  '390x844': 'below',
  '844x390': 'side',
  '768x1024': 'below',
  '820x1180': 'below',
  '1024x768': 'side',
  '1180x820': 'side',
  '1024x700': 'side',
  '1280x800': 'side',
  '1440x900': 'side',
  '1920x1080': 'side',
};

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
  arrange: string;
  zoomed: boolean;
  scrollW: number;
  scrollH: number;
  innerW: number;
  innerH: number;
  field: Box;
  build: Box;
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
  assert.equal(s.arrange, EXPECTED[label], `${label}: arrangement`);
  assert.ok(s.scrollW <= s.innerW && s.scrollH <= s.innerH, `${label}: no page scroll (${s.scrollW}x${s.scrollH})`);
  assert.ok(inside(s.field, s), `${label}: the whole field is visible`);
  if (s.zoomed) {
    // D-039: a zoomed field follows the beaver, so it may grow along the free axis.
    const aspect = Math.max(s.field.width, s.field.height) / Math.min(s.field.width, s.field.height);
    assert.ok(aspect <= 1.61, `${label}: zoomed field within 1.6:1 (${s.field.width}x${s.field.height})`);
    assert.ok(Math.min(s.field.width, s.field.height) < 600, `${label}: only small fields zoom`);
  } else {
    assert.ok(Math.abs(s.field.width - s.field.height) <= 1, `${label}: the field is square`);
  }
  assert.ok(s.field.top >= s.hud.bottom - 0.5, `${label}: the field sits under the HUD`);
  assert.ok(inside(s.build, s), `${label}: Build is on screen`);
  assert.ok(!overlaps(s.build, s.field), `${label}: Build does not cover the field`);
  if (kind === 'desktop') {
    assert.equal(s.controls, 'pad', `${label}: desktop gets the pad`);
    assert.equal(s.stick, null, `${label}: no stick on desktop`);
    assert.ok(s.pad && inside(s.pad, s) && !overlaps(s.pad, s.field), `${label}: pad on screen beside or below the field`);
    assert.equal(s.padCells.length, 9);
    for (const cell of s.padCells) assert.ok(cell.width >= 56 && cell.height >= 56, `${label}: pad cell ${cell.width}x${cell.height} >= 56`);
    assert.ok(s.build.width >= 56 && s.build.height >= 56, `${label}: Build ${s.build.width}x${s.build.height}`);
  } else {
    assert.equal(s.controls, 'joystick', `${label}: touch devices get the stick`);
    assert.equal(s.pad, null, `${label}: no pad on touch`);
    assert.ok(s.stick && inside(s.stick, s) && !overlaps(s.stick, s.field), `${label}: stick zone on screen beside or below the field`);
    assert.ok(s.stickBase && inside(s.stickBase, s), `${label}: idle stick inside the viewport`);
    const min = kind === 'tablet' ? 64 : 44;
    assert.ok(s.build.width >= min && s.build.height >= min, `${label}: Build ${s.build.width}x${s.build.height} >= ${min}`);
    assert.ok(s.stick.width >= min && s.stick.height >= min, `${label}: stick zone >= ${min}`);
    if (kind === 'tablet') {
      assert.ok(s.build.left > s.innerW / 2 && s.build.top > s.innerH / 2, `${label}: tablet Build sits lower right`);
    }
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

const activeCells = (page: Page): Promise<number[]> =>
  page.$$eval('.pad-cell', (cells) => cells.flatMap((c, i) => ((c as HTMLElement).dataset.active === 'true' ? [i] : [])));

describe('adaptive play screen (D-036)', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('phones: the stick and Build fit below or beside the field at every size, through rotation', async () => {
    const { context, page, errors } = await startRound('phone', size(360, 740));
    try {
      checkLayout(await snapshot(page), 'phone', '360x740');
      await walkSizes(page, 'phone', [size(390, 844), size(844, 390), size(360, 740)]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('tablets: lays out every size, steers by a touch drag, builds by a tap and survives rotation', async () => {
    const { context, page, errors } = await startRound('tablet', size(768, 1024));
    try {
      checkLayout(await snapshot(page), 'tablet', '768x1024');
      await walkSizes(page, 'tablet', [size(1024, 768), size(820, 1180)]);

      // Rotate 820 x 1180 -> 1180 x 820 mid-round: below -> side, same round.
      const portrait = await snapshot(page);
      assert.equal(portrait.arrange, 'below');
      await page.setViewportSize(size(1180, 820));
      await page.waitForTimeout(400);
      await settled(page);
      const landscape = await snapshot(page);
      checkLayout(landscape, 'tablet', '1180x820');
      assert.equal(landscape.arrange, 'side');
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

      // Build by tap.
      const from = await frameCount(page);
      const build = centre(landscape.build);
      await page.touchscreen.tap(build.x, build.y);
      await expectBuild(page, from, 'tablet tap');
      assert.equal((await snapshot(page)).screen, 'Playing');

      await walkSizes(page, 'tablet', [size(820, 1180), size(768, 1024)]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('desktops: the pad steers with the mouse, mirrors the keyboard, and Build clicks at every size', async () => {
    const { context, page, errors } = await startRound('desktop', size(1280, 800));
    try {
      const s = await snapshot(page);
      checkLayout(s, 'desktop', '1280x800');
      assert.ok(await page.isVisible('.key-hints'), 'key hints beside the field');

      // Hold north with the mouse, slide onto east, release.
      const north = centre(s.padCells[1]!);
      const east = centre(s.padCells[5]!);
      await page.mouse.move(north.x, north.y);
      await page.mouse.down();
      await expectDirection(page, N, 'pad north held');
      assert.deepEqual(await activeCells(page), [1], 'north lit');
      await page.mouse.move(east.x, east.y);
      await expectDirection(page, E, 'pad slid to east');
      assert.deepEqual(await activeCells(page), [5], 'east lit');
      await page.mouse.up();
      await expectDirection(page, IDLE, 'pad released');
      assert.deepEqual(await activeCells(page), [], 'nothing lit');

      // The keyboard still steers and the pad mirrors it.
      await page.keyboard.down('ArrowLeft');
      await expectDirection(page, W, 'arrow left held');
      assert.deepEqual(await activeCells(page), [3], 'west lit for the key');
      await page.keyboard.up('ArrowLeft');
      await expectDirection(page, IDLE, 'arrow left released');

      // Build by click, and by Space.
      let from = await frameCount(page);
      await page.click('.build-btn');
      await expectBuild(page, from, 'desktop click');
      from = await frameCount(page);
      await page.keyboard.press('Space');
      await expectBuild(page, from, 'desktop Space');

      await walkSizes(page, 'desktop', [size(1024, 700), size(1440, 900), size(1920, 1080), size(1280, 800)]);

      // A narrow desktop window moves the pad and Build below the field.
      await page.setViewportSize(size(700, 800));
      await page.waitForTimeout(350);
      await settled(page);
      const narrow = await snapshot(page);
      assert.equal(narrow.arrange, 'below');
      assert.ok(narrow.pad && inside(narrow.pad, narrow) && narrow.pad.top >= narrow.field.bottom - 1, 'pad below the field');
      assert.ok(inside(narrow.build, narrow) && narrow.build.top >= narrow.field.bottom - 1, 'Build below the field');
      assert.ok(narrow.scrollH <= narrow.innerH, 'still no page scroll');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('the Controls setting gives a phone the pad (by touch) and ?controls=touch gives a desktop the stick', async () => {
    const phone = await startRound('phone', size(390, 844), { controls: 'pad' });
    try {
      const s = await snapshot(phone.page);
      assert.equal(s.controls, 'pad');
      assert.equal(s.stick, null);
      for (const cell of s.padCells) assert.ok(cell.width >= 56 && cell.height >= 56, 'touch-sized pad cells');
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
      assert.equal(s.controls, 'joystick');
      assert.equal(s.pad, null);
      assert.ok(s.stick && inside(s.stick, s));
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
