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
  await page.click('.launch-play');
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

      const views = new Set<number>();
      const poses = new Set<number>();
      let hammered = false;
      const caustics = new Set<number>();
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const s = await sample(page);
        const { view, pose } = parseFrame(s.frame);
        views.add(view);
        poses.add(pose);
        if (s.constructing && (pose === 5 || pose === 6)) hammered = true;
        caustics.add(Math.round(s.caustic * 1000));
        assert.ok(Math.abs(s.beaverDepth - (10 + s.beaverY / 1536) - 0.001) < 1e-6, 'the beaver sorts by its ground point');
        for (const t of s.sorted) assert.ok(Math.abs(t.depth - (10 + t.y / 1536)) < 1e-9, 'props sort by their ground point');
        for (const r of s.trainRotations) assert.ok(r > -Math.PI / 2 - 1e-9 && r <= Math.PI / 2 + 1e-9, 'carried logs keep their lit side up');
        assert.ok(s.trainShadowed, 'every carried log casts a shadow');
        if (views.size >= 4 && hammered && [0, 1, 2, 3].every((p) => poses.has(p))) break;
        await page.waitForTimeout(40);
      }
      assert.ok(views.size >= 4, `several facings drawn (${[...views].join(',')})`);
      assert.ok([0, 1, 2, 3].every((p) => poses.has(p)), `all four walk frames (${[...poses].join(',')})`);
      assert.ok(hammered, 'a hammering pose while the bridge is built');
      assert.ok(caustics.size > 3, 'caustics shimmer');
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
