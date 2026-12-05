/**
 * The 3/4 depth art in the real page (art lane), run by `npm run test:browser`:
 * the beaver is drawn from eight painted facings with walk, idle and
 * building poses; trees, rocks and the lodge are y-sorted by their ground
 * point and fade when the beaver walks behind them; and reduced motion
 * holds the decorative motion still (no breathing, bob or caustic shimmer).
 * Presentation only: G12 and G13 in client-game-round cover the simulation.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `Chrome not found at ${CHROME}`;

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

const openGame = async (query: string, reducedMotion: boolean | null): Promise<{ page: Page; errors: string[]; close(): Promise<void> }> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: { width: 600, height: 600 }, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: 'none', url: base }]);
  await context.addInitScript((reduced) => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: reduced, helpSeen: true }));
    } catch {
      // Storage unavailable: help shows once, which these tests do not need.
    }
  }, reducedMotion);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/game.html?${query}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  // Logged out, the main button races live as a guest (D-046); practice is the Practice tile.
  await page.click('.launch-more .launch-tile:has-text("Practice")');
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 30_000 });
  return { page, errors, close: () => context.close() };
};

/** What one rendered frame shows (harness debug hooks; scene fields are read, never written). */
type Sample = {
  frame: string;
  scale: number;
  beaverDepth: number;
  beaverY: number;
  constructing: boolean;
  caustic: number;
  ripple: number;
  sorted: { y: number; depth: number }[];
  trainRotations: number[];
  trainShadowed: boolean;
};

const sample = (page: Page): Promise<Sample> =>
  page.evaluate(() => {
    type Img = { x: number; y: number; depth: number; alpha: number; rotation: number; scaleY: number; visible: boolean; frame: { name: string } };
    const g = globalThis as unknown as {
      __bbScene: { beaver: Img; talls: { img: Img; y: number }[]; caustics: { a: Img }[]; ripples: { img: Img }[]; train: { img: Img; shadow: Img }[] };
      __bbRuntime: { driver: { game: { state: { construction: unknown } } } };
    };
    const s = g.__bbScene;
    const train = s.train.filter((t) => t.img.visible);
    return {
      frame: s.beaver.frame.name,
      scale: s.beaver.scaleY,
      beaverDepth: s.beaver.depth,
      beaverY: s.beaver.y,
      constructing: g.__bbRuntime.driver.game.state.construction !== null,
      caustic: s.caustics[0]?.a.alpha ?? -1,
      ripple: s.ripples[0]?.img.x ?? -1,
      sorted: s.talls.map((t) => ({ y: t.y, depth: t.img.depth })),
      trainRotations: train.map((t) => t.img.rotation),
      trainShadowed: train.every((t) => t.shadow.visible),
    };
  });

const parseFrame = (name: string): { view: number; pose: number } => {
  const match = /^b(\d)-(\d)$/.exec(name);
  assert.ok(match, `beaver frame ${name}`);
  return { view: Number(match[1]), pose: Number(match[2]) };
};

describe('3/4 depth art in the browser', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('draws the beaver from eight painted facings, walks, idles and hammers, and y-sorts every tall prop', async () => {
    const { page, errors, close } = await openGame('touch=0&autopilot=1', null);
    try {
      const frames = await page.evaluate(() => {
        const g = globalThis as unknown as { __bbScene: { textures: { get(key: string): { getFrameNames(): string[] } } } };
        return g.__bbScene.textures.get('bb-beaver').getFrameNames();
      });
      for (let view = 0; view < 8; view += 1) for (let pose = 0; pose < 7; pose += 1) assert.ok(frames.includes(`b${view}-${pose}`), `frame b${view}-${pose} painted`);

      // Record every rendered frame inside the page, so a slow test runner never
      // misses the half-second build: the round is held still for a moment
      // when construction starts, then resumed.
      await page.evaluate(() => {
        type Img = { y: number; depth: number; rotation: number; visible: boolean; alpha: number; frame: { name: string } };
        const g = globalThis as unknown as {
          __bbScene: { beaver: Img; talls: { img: Img; y: number }[]; caustics: { a: Img }[]; train: { img: Img; shadow: Img }[] };
          __bbRuntime: { setPaused(paused: boolean): boolean; driver: { game: { state: { construction: unknown } } } };
          __artRec: { views: Record<number, true>; poses: Record<number, true>; hammered: boolean; held: boolean; caustics: Record<number, true>; bad: string[] };
        };
        const rec = { views: {}, poses: {}, hammered: false, held: false, caustics: {}, bad: [] as string[] };
        g.__artRec = rec;
        const flag = (message: string): void => {
          if (rec.bad.length < 5 && !rec.bad.includes(message)) rec.bad.push(message);
        };
        const loop = (): void => {
          const s = g.__bbScene;
          const rt = g.__bbRuntime;
          const match = /^b(\d)-(\d)$/.exec(s.beaver.frame.name);
          if (!match) flag(`unexpected frame ${s.beaver.frame.name}`);
          const view = Number(match?.[1]);
          const pose = Number(match?.[2]);
          rec.views = { ...rec.views, [view]: true };
          rec.poses = { ...rec.poses, [pose]: true };
          const building = rt.driver.game.state.construction !== null;
          if (building && !rec.held) {
            rec.held = true;
            rt.setPaused(true);
            setTimeout(() => rt.setPaused(false), 700);
          }
          if (building && (pose === 5 || pose === 6)) rec.hammered = true;
          rec.caustics = { ...rec.caustics, [Math.round((s.caustics[0]?.a.alpha ?? 0) * 1000)]: true };
          if (Math.abs(s.beaver.depth - (10 + s.beaver.y / 1536) - 0.001) > 1e-6) flag('the beaver sorts by its ground point');
          for (const t of s.talls) if (Math.abs(t.img.depth - (10 + t.y / 1536)) > 1e-9) flag('props sort by their ground point');
          for (const t of s.train) {
            if (!t.img.visible) continue;
            if (!(t.img.rotation > -Math.PI / 2 - 1e-9 && t.img.rotation <= Math.PI / 2 + 1e-9)) flag('carried logs keep their lit side up');
            if (!t.shadow.visible) flag('every carried log casts a shadow');
          }
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
      });
      await page
        .waitForFunction(
          () => {
            const rec = (globalThis as unknown as { __artRec: { views: object; poses: Record<number, true>; hammered: boolean } }).__artRec;
            return Object.keys(rec.views).length >= 4 && rec.hammered && [0, 1, 2, 3].every((p) => rec.poses[p]);
          },
          null,
          { timeout: 40_000 }
        )
        .catch(() => undefined);
      const rec = await page.evaluate(
        () => (globalThis as unknown as { __artRec: { views: object; poses: object; hammered: boolean; caustics: object; bad: string[] } }).__artRec
      );
      const views = Object.keys(rec.views);
      const poses = Object.keys(rec.poses).map(Number);
      assert.deepEqual(rec.bad, [], 'depth, rotation and shadow invariants hold on every frame');
      assert.ok(views.length >= 4, `several facings drawn (${views.join(',')})`);
      assert.ok([0, 1, 2, 3].every((p) => poses.includes(p)), `all four walk frames (${poses.join(',')})`);
      assert.ok(rec.hammered, 'a hammering pose while the bridge is built');
      assert.ok(Object.keys(rec.caustics).length > 3, 'caustics shimmer');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('fades a tree the beaver walks behind and restores it in front', async () => {
    const { page, errors, close } = await openGame('touch=0', null);
    try {
      await page.click('.pause-btn');
      // Practice only and presentation only: stand the beaver north, then south, of an interior tree.
      const place = (where: 'north' | 'south'): Promise<number> =>
        page.evaluate(async (side) => {
          type Img = { alpha: number };
          const g = globalThis as unknown as {
            __bbScene: { talls: { img: Img; y: number; box: { x: number; y: number; w: number; h: number } }[]; lodgeTall: unknown };
            __bbRuntime: { driver: { game: { state: { playerX: number; playerY: number }; context: { manifest: { world: { tiles: number[] } } } } } };
          };
          const scene = g.__bbScene;
          const tree = scene.talls.find((t) => t !== scene.lodgeTall && t.y > 3 * 64 && t.y < 20 * 64);
          if (!tree) throw new Error('no interior tree');
          const tileX = Math.floor((tree.box.x + tree.box.w / 2) / 64);
          const tileY = Math.floor(tree.y / 64);
          const state = g.__bbRuntime.driver.game.state;
          state.playerX = tileX * 1024 + 512;
          state.playerY = side === 'north' ? tileY * 1024 - 200 : (tileY + 1) * 1024 + 300;
          await new Promise((r) => setTimeout(r, 700));
          return tree.img.alpha;
        }, where);
      const behind = await place('north');
      assert.ok(behind < 0.8, `the tree in front of the beaver fades (${behind})`);
      const inFront = await place('south');
      assert.equal(inFront, 1, 'the tree behind the beaver is solid');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('holds decorative motion still under reduced motion', async () => {
    const { page, errors, close } = await openGame('touch=0&autopilot=1', true);
    try {
      const first = await sample(page);
      const scales = new Set<number>();
      const caustics = new Set<number>();
      const ripples = new Set<number>();
      const poses = new Set<number>();
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline) {
        const s = await sample(page);
        scales.add(Math.round(s.scale * 1e6));
        caustics.add(Math.round(s.caustic * 1e6));
        ripples.add(Math.round(s.ripple * 1e3));
        poses.add(parseFrame(s.frame).pose);
        await page.waitForTimeout(60);
      }
      assert.equal(scales.size, 1, 'no breathing or squash');
      assert.equal(caustics.size, 1, 'caustics hold still');
      assert.equal(ripples.size, 1, 'ripples hold still');
      assert.ok([...poses].every((p) => p === 1 || p === 3 || p === 4 || p === 5), `walking without the bob (${[...poses].join(',')})`);
      assert.ok(first.scale > 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});
