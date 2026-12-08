/**
 * The zoomed follow camera and the mini-map (D-039) in the real page, run by
 * `npm run test:browser`:
 *
 *  - a phone-sized field zooms in and follows the beaver, with the mini-map
 *    in its corner; a desktop-sized field keeps the whole world and no map;
 *  - the mini-map's log count is the engine's logs on the ground, and drops
 *    when one is collected; its name says the counts and the way home;
 *  - resizing mid-round never changes the tick or the outcome (the same
 *    autopilot round, resized or not, gives the identical transcript);
 *  - the mini-map sits inside the field and never overlaps the HUD or the
 *    controls, collapsed or enlarged, at phone portrait and landscape,
 *    tablet and desktop sizes; tapping it never steals the stick or Space;
 *  - carrying logs with the lodge out of view pins a home badge to the edge.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { InputFrame } from '../../src/shared/contracts/api.ts';
import type { RunSummary } from '../../src/shared/contracts/engine.ts';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `system Chrome not found at ${CHROME}`;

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

type Kind = 'phone' | 'tablet' | 'desktop';
type Size = { width: number; height: number };
type Round = { context: BrowserContext; page: Page; errors: string[] };

/** A logged-out practice round; `autopilot` plays the harness route by itself. */
const startRound = async (kind: Kind, size: Size, options: { autopilot?: boolean; reducedMotion?: boolean; waitPlaying?: boolean; dpr?: number } = {}): Promise<Round> => {
  if (!browser) throw new Error('no browser');
  const touch = kind !== 'desktop';
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: options.dpr ?? 1, hasTouch: touch, isMobile: touch });
  await context.addCookies([{ name: 'u', value: 'none', url: base }]);
  await context.addInitScript((reducedMotion) => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion, helpSeen: true }));
    } catch {
      // Storage unavailable: defaults apply.
    }
  }, options.reducedMotion ?? true);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/game.html${options.autopilot ? '?autopilot=1' : ''}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  // Logged out, the main button races live as a guest (D-046); practice is the Practice tile.
  await page.click('.launch-more .launch-tile:has-text("Practice")');
  if (options.waitPlaying !== false) {
    await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 15_000 });
    await page.waitForTimeout(300);
  }
  return { context, page, errors };
};

type Rect = { x: number; y: number; width: number; height: number };
type CameraProbe = {
  mode: 'full' | 'follow';
  tilePx: number;
  zoom: number;
  centre: { x: number; y: number };
  view: Rect;
  /** The beaver in world px. */
  beaver: { x: number; y: number };
  tick: number;
  worldLogs: number;
  carried: number;
  minimap: { hidden: boolean; logs: string; label: string; expanded: string };
};

const probe = (page: Page): Promise<CameraProbe> =>
  page.evaluate(() => {
    const g = globalThis as unknown as {
      __bbScene: { cameraView(): { mode: 'full' | 'follow'; tilePx: number; zoom: number; centre: { x: number; y: number }; view: Rect } };
      __bbRuntime: { driver: { game: { state: { tick: number; playerX: number; playerY: number; worldLogs: string[]; carried: string[] } } } };
    };
    const cam = g.__bbScene.cameraView();
    const state = g.__bbRuntime.driver.game.state;
    const map = document.querySelector<HTMLElement>('.minimap');
    return {
      mode: cam.mode,
      tilePx: cam.tilePx,
      zoom: cam.zoom,
      centre: { ...cam.centre },
      view: { ...cam.view },
      beaver: { x: (state.playerX * 64) / 1024, y: (state.playerY * 64) / 1024 },
      tick: state.tick,
      worldLogs: state.worldLogs.length,
      carried: state.carried.length,
      minimap: {
        hidden: map === null || map.hidden !== false,
        logs: map?.dataset.logs ?? '',
        label: map?.getAttribute('aria-label') ?? '',
        expanded: map?.dataset.expanded ?? '',
      },
    };
  });

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Boxes = { map: Box | null; tab: Box | null; field: Box; hud: Box; controls: Box[]; innerW: number; innerH: number };

const boxes = (page: Page): Promise<Boxes> =>
  page.evaluate(() => {
    const box = (el: Element | null): Box | null => {
      if (!el || (el as HTMLElement).hidden) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const map = document.querySelector('.minimap');
    const controls = ['.stick-zone', '.move-pad', '.build-btn', '.play-tools', '.key-hints', '.pause-btn', '.end-btn']
      .flatMap((sel) => [...document.querySelectorAll(sel)])
      .map((el) => box(el))
      .filter((b): b is Box => b !== null);
    return {
      map: box(map),
      tab: map && !(map as HTMLElement).hidden ? box(map.querySelector('.minimap-count')) : null,
      field: box(document.querySelector('.play-field'))!,
      hud: box(document.querySelector('.play-hud'))!,
      controls,
      innerW: innerWidth,
      innerH: innerHeight,
    };
  });

const overlaps = (a: Box, b: Box): boolean => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const within = (a: Box, b: Box): boolean => a.left >= b.left - 0.5 && a.top >= b.top - 0.5 && a.right <= b.right + 0.5 && a.bottom <= b.bottom + 0.5;
const inside = (p: { x: number; y: number }, r: Rect, margin = 0): boolean =>
  p.x >= r.x + margin && p.x <= r.x + r.width - margin && p.y >= r.y + margin && p.y <= r.y + r.height - margin;

const checkMapPlacement = (b: Boxes, label: string): void => {
  assert.ok(b.map, `${label}: the map shows`);
  assert.ok(within(b.map, b.field), `${label}: the map is inside the field`);
  if (b.tab) assert.ok(within(b.tab, b.field), `${label}: the logs-left tab is inside the field`);
  for (const part of [b.map, b.tab]) {
    if (!part) continue;
    assert.ok(!overlaps(part, b.hud), `${label}: clear of the HUD`);
    for (const control of b.controls) assert.ok(!overlaps(part, control), `${label}: clear of a control at ${JSON.stringify(control)}`);
  }
  assert.ok(b.map.width >= 92, `${label}: legible (${b.map.width} px)`);
};

type LastRun = { frames: InputFrame[]; summary: RunSummary };
const lastRun = async (page: Page): Promise<LastRun> => {
  await page.waitForFunction(() => (globalThis as unknown as { __bbLastRun?: unknown }).__bbLastRun !== undefined, null, { timeout: 90_000 });
  return page.evaluate(() => (globalThis as unknown as { __bbLastRun: LastRun }).__bbLastRun);
};

describe('follow camera and mini-map (D-039)', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('a phone-sized field zooms in and follows the beaver, with the map in its corner', async () => {
    const { context, page, errors } = await startRound('phone', { width: 390, height: 844 }, { autopilot: true, reducedMotion: false });
    try {
      const first = await probe(page);
      assert.equal(first.mode, 'follow');
      assert.ok(first.tilePx >= 27 && first.tilePx <= 36, `readable tiles covering the tall viewport (${first.tilePx.toFixed(1)})`);
      const across = 390 / first.tilePx;
      assert.ok(across >= 11 && across <= 13.1, `11 to 13 tiles across (${across.toFixed(1)})`);
      assert.ok(first.view.width < 1536 && first.view.height <= 1536.5, 'covers viewport inside the world');
      assert.equal(first.minimap.hidden, false, 'the mini-map shows');
      const field = (await boxes(page)).field;
      assert.ok(field.height > field.width * 1.3, `the zoomed field fills the free height (${field.width}x${field.height})`);

      let travelled = 0;
      let last = first.centre;
      for (let i = 0; i < 24; i += 1) {
        await page.waitForTimeout(250);
        const p = await probe(page);
        assert.ok(inside(p.beaver, p.view, 40), `the beaver stays in view (${JSON.stringify(p.beaver)} in ${JSON.stringify(p.view)})`);
        assert.ok(p.view.x >= -0.5 && p.view.y >= -0.5 && p.view.x + p.view.width <= 1536.5 && p.view.y + p.view.height <= 1536.5, 'clamped to the world');
        travelled += Math.hypot(p.centre.x - last.x, p.centre.y - last.y);
        last = p.centre;
      }
      assert.ok(travelled > 150, `the camera moved with the beaver (${travelled.toFixed(0)} px)`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('a desktop-sized field keeps the whole world and needs no map', async () => {
    const { context, page, errors } = await startRound('desktop', { width: 1440, height: 900 }, { autopilot: true });
    try {
      for (let i = 0; i < 4; i += 1) {
        const p = await probe(page);
        assert.equal(p.mode, 'full');
        assert.ok(Math.abs(p.view.width - 1536) < 1 && Math.abs(p.view.height - 1536) < 1, `the whole world (${p.view.width}x${p.view.height})`);
        assert.deepEqual(p.centre, { x: 768, y: 768 });
        assert.equal(p.minimap.hidden, true);
        await page.waitForTimeout(400);
      }
      const view = await page.evaluate(() => (globalThis as unknown as { __bbScene: { worldView(): Size } }).__bbScene.worldView());
      assert.deepEqual(view, { width: 1536, height: 1536 });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it("the map's log count is the engine's logs on the ground and drops when one is collected", async () => {
    const { context, page, errors } = await startRound('phone', { width: 390, height: 844 }, { autopilot: true });
    try {
      const start = await probe(page);
      assert.equal(start.minimap.logs, String(start.worldLogs));
      assert.ok(await page.evaluate(() => { const map = document.querySelector<HTMLElement>('.minimap')!; return map.querySelector('.minimap-count')?.textContent === `${map.dataset.logs}left`; }), 'visible counter and map data agree in the same frame');
      // The name is refreshed a few times a second, so it may trail a pickup briefly.
      const nameMatchesCount = (): Promise<unknown> =>
        page.waitForFunction(() => {
          const map = document.querySelector<HTMLElement>('.minimap');
          const label = map?.getAttribute('aria-label') ?? '';
          return new RegExp(`^Map: ${map?.dataset.logs} logs? left, (you are home|home to the (north|south|east|west|north-east|north-west|south-east|south-west))`).test(label);
        }, null, { timeout: 2_000 });
      await nameMatchesCount();
      await page.waitForFunction(
        (n) => (globalThis as unknown as { __bbRuntime: { driver: { game: { state: { worldLogs: string[] } } } } }).__bbRuntime.driver.game.state.worldLogs.length < n,
        start.worldLogs,
        { timeout: 20_000 }
      );
      await page.waitForTimeout(150);
      const later = await probe(page);
      assert.ok(later.worldLogs < start.worldLogs);
      assert.equal(later.minimap.logs, String(later.worldLogs), 'the map follows the engine');
      await nameMatchesCount();
      // Walking away from the lodge, the name gives the way home in words.
      await page.waitForFunction(() => /home to the /.test(document.querySelector('.minimap')?.getAttribute('aria-label') ?? ''), null, { timeout: 20_000 });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('the lean mobile budget and resizing mid-round change neither the tick nor the outcome', async () => {
    const steady = startRound('phone', { width: 390, height: 844 }, { autopilot: true, waitPlaying: false });
    const resized = startRound('phone', { width: 390, height: 844 }, { autopilot: true, dpr: 3 });
    const [a, b] = await Promise.all([steady, resized]);
    try {
      const quality = await b.page.evaluate(async () => {
        const g = globalThis as unknown as { __bbRender: { quality: string; ratio: number; size: { width: number; height: number }; frame(now: number): void }; __bbScene: { game: { config: { antialiasGL: boolean }; loop: { smoothStep: boolean } } } };
        const surface = g.__bbRender;
        const before = { ...surface.size };
        const ratio = surface.ratio;
        // Simulate a sustained slow device in the presentation monitor only.
        // Neither the server clock nor the engine's samples see this clock.
        const now = performance.now();
        for (let t = 0; t < 8000; t += 34) surface.frame(now + t);
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        return { quality: surface.quality, smaller: surface.ratio <= ratio, sameViewport: JSON.stringify(before) === JSON.stringify(surface.size), msaa: g.__bbScene.game.config.antialiasGL, smoothedTime: g.__bbScene.game.loop.smoothStep };
      });
      assert.deepEqual(quality, { quality: 'low', smaller: true, sameViewport: true, msaa: false, smoothedTime: false });
      const sizes: Size[] = [
        { width: 900, height: 900 },
        { width: 844, height: 390 },
        { width: 1180, height: 820 },
        { width: 360, height: 740 },
        { width: 820, height: 1180 },
        { width: 390, height: 844 },
      ];
      const modes = new Set<string>();
      for (const size of sizes) {
        await b.page.setViewportSize(size);
        await b.page.waitForTimeout(700);
        // The tick is exactly what the clock says is due (give or take a frame), so no resize stalled or skipped it.
        const timing = await b.page.evaluate(() => {
          const rt = (globalThis as unknown as { __bbRuntime: { driver: { startAtMs: number; game: { state: { tick: number } } }; session: { clock: { now(): number } } } }).__bbRuntime;
          const due = Math.min(1800, Math.floor(((rt.session.clock.now() - rt.driver.startAtMs) * 30) / 1000));
          return { tick: rt.driver.game.state.tick, due };
        });
        assert.ok(timing.due - timing.tick >= 0 && timing.due - timing.tick <= 3, `${size.width}x${size.height}: tick ${timing.tick} vs due ${timing.due}`);
        modes.add((await probe(b.page)).mode);
      }
      assert.deepEqual([...modes].sort(), ['follow', 'full'], 'the resizes crossed between the two views');
      const [runA, runB] = await Promise.all([lastRun(a.page), lastRun(b.page)]);
      assert.equal(runA.frames.length, 600);
      assert.deepEqual(runB.frames, runA.frames, 'identical transcripts');
      assert.deepEqual(runB.summary, runA.summary, 'identical results');
      assert.deepEqual(a.errors, []);
      assert.deepEqual(b.errors, []);
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });

  it('the map never overlaps the HUD or the controls, collapsed or enlarged, in every layout', async () => {
    const layouts: { kind: Kind; size: Size; zoomed: boolean }[] = [
      { kind: 'phone', size: { width: 390, height: 844 }, zoomed: true },
      { kind: 'phone', size: { width: 360, height: 740 }, zoomed: true },
      { kind: 'phone', size: { width: 844, height: 390 }, zoomed: true },
      { kind: 'tablet', size: { width: 820, height: 1180 }, zoomed: true },
      { kind: 'tablet', size: { width: 1180, height: 820 }, zoomed: true },
      { kind: 'desktop', size: { width: 1440, height: 900 }, zoomed: false },
      { kind: 'desktop', size: { width: 1024, height: 700 }, zoomed: false },
      { kind: 'desktop', size: { width: 860, height: 560 }, zoomed: true },
    ];
    for (const kind of ['phone', 'tablet', 'desktop'] as const) {
      const group = layouts.filter((l) => l.kind === kind);
      const { context, page, errors } = await startRound(kind, group[0]!.size);
      try {
        for (const { size, zoomed } of group) {
          await page.setViewportSize(size);
          await page.waitForTimeout(400);
          const label = `${kind} ${size.width}x${size.height}`;
          const p = await probe(page);
          assert.equal(p.mode, zoomed ? 'follow' : 'full', `${label}: view`);
          const b = await boxes(page);
          if (!zoomed) {
            assert.equal(b.map, null, `${label}: no map over the whole-world view`);
            continue;
          }
          checkMapPlacement(b, label);
          // Enlarge it with a tap or click, check again, and put it back.
          if (kind === 'desktop') await page.click('.minimap');
          else await page.tap('.minimap');
          await page.waitForTimeout(150);
          assert.equal((await probe(page)).minimap.expanded, 'true', `${label}: a tap enlarges it`);
          const big = await boxes(page);
          checkMapPlacement(big, `${label} enlarged`);
          assert.ok(big.map!.width > b.map!.width * 1.3, `${label}: noticeably bigger`);
          if (kind === 'desktop') await page.keyboard.press('KeyM');
          else await page.tap('.minimap');
          await page.waitForTimeout(150);
          assert.equal((await probe(page)).minimap.expanded, 'false', `${label}: and back`);
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  it('tapping the map steals neither the stick nor Space', async () => {
    const phone = await startRound('phone', { width: 390, height: 844 });
    try {
      await phone.page.tap('.minimap');
      const s = (await boxes(phone.page)).controls[0]!;
      const cdp = await phone.context.newCDPSession(phone.page);
      const at = { x: s.left + s.width / 2, y: s.top + s.height * 0.6 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...at, id: 1 }] });
      for (let step = 1; step <= 4; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x + step * 15, y: at.y, id: 1 }] });
      await phone.page.waitForTimeout(550);
      const frames = await phone.page.evaluate(() => (globalThis as unknown as { __bbRuntime: { driver: { frames: { direction: number }[] } } }).__bbRuntime.driver.frames.slice(-3));
      assert.deepEqual(frames.map((f) => f.direction), [0, 0, 0], 'the stick still steers east after a map tap');
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.deepEqual(phone.errors, []);
    } finally {
      await phone.context.close();
    }
    const desktop = await startRound('desktop', { width: 860, height: 560 });
    try {
      await desktop.page.click('.minimap');
      assert.equal(await desktop.page.evaluate(() => document.activeElement?.classList.contains('minimap')), false, 'the map never takes focus');
      const from = await desktop.page.evaluate(() => (globalThis as unknown as { __bbRuntime: { driver: { frames: unknown[] } } }).__bbRuntime.driver.frames.length);
      await desktop.page.keyboard.press('Space');
      await desktop.page.waitForTimeout(350);
      const builds = await desktop.page.evaluate(
        (start) => (globalThis as unknown as { __bbRuntime: { driver: { frames: { build: boolean }[] } } }).__bbRuntime.driver.frames.slice(start).filter((f) => f.build).length,
        from
      );
      assert.equal(builds, 1, 'Space still builds after a map click');
      assert.equal((await probe(desktop.page)).minimap.expanded, 'true', 'and Space did not toggle the map');
      assert.deepEqual(desktop.errors, []);
    } finally {
      await desktop.context.close();
    }
  });

  it('pins a home badge to the view edge while carrying with the lodge out of view', async () => {
    const { context, page, errors } = await startRound('phone', { width: 390, height: 844 }, { autopilot: true });
    try {
      let seen = false;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && !seen) {
        const s = await page.evaluate(() => {
          const g = globalThis as unknown as {
            __bbScene: { homePin: { visible: boolean; x: number; y: number }; lodgePx: { x: number; y: number }; cameraView(): { view: Rect } };
            __bbRuntime: { driver: { game: { state: { carried: string[] } } } };
          };
          return { pin: { visible: g.__bbScene.homePin.visible, x: g.__bbScene.homePin.x, y: g.__bbScene.homePin.y }, lodge: g.__bbScene.lodgePx, view: g.__bbScene.cameraView().view, carried: g.__bbRuntime.driver.game.state.carried.length };
        });
        const lodgeOut = !inside(s.lodge, s.view, -26);
        if (s.pin.visible) {
          assert.ok(s.carried > 0, 'only while carrying (or in the final seconds)');
          assert.ok(inside(s.pin, s.view), 'the pin is on screen');
          assert.ok(lodgeOut || !inside(s.lodge, s.view, 0), 'and the lodge is not');
          seen = true;
        }
        await page.waitForTimeout(150);
      }
      assert.ok(seen, 'the home pin showed');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
