/**
 * End-to-end rounds in the real page (A21), run by `npm run test:browser`.
 * The preview harness runs the real Hono app (A30 bootstrap and run start)
 * on a free port and is stopped by PID. Each round's transcript is replayed
 * in Node with the shared engine.
 *
 *  - G12 (browser half): a ranked round played with the keyboard replays to
 *    the identical summary and final state hash; rotating the viewport
 *    mid-round neither restarts it nor changes the visible world.
 *  - G13: the same scripted input at 30, 60 and 120 frames a second gives
 *    identical transcripts and results.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { BootstrapResponse, InputFrame } from '../../src/shared/contracts/api.ts';
import type { RunSummary } from '../../src/shared/contracts/engine.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { replayRun } from '../../src/shared/game/index.ts';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `system Chrome not found at ${CHROME}`;

type LastRun = { frames: InputFrame[]; summary: RunSummary; endedEarly: boolean; mode: string; contentHash: string };

let harness: ChildProcess | null = null;
let base = '';
let browser: Browser | null = null;
let manifest: DailyManifest | null = null;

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

const openGame = async (query: string, user: string, size = { width: 390, height: 844 }): Promise<{ page: Page; errors: string[]; close(): Promise<void> }> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: user, url: base }]);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: null, helpSeen: true }));
    } catch {
      // Storage unavailable: help shows once, which the test tolerates.
    }
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/game.html?${query}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  return { page, errors, close: () => context.close() };
};

const waitForScreen = (page: Page, name: string, timeout = 10_000): Promise<unknown> =>
  page.waitForFunction((want) => document.getElementById('app')?.dataset.screen === want, name, { timeout });

const lastRun = async (page: Page): Promise<LastRun> => {
  await page.waitForFunction(() => (globalThis as unknown as { __bbLastRun?: unknown }).__bbLastRun !== undefined, null, { timeout: 90_000 });
  return page.evaluate(() => (globalThis as unknown as { __bbLastRun: LastRun }).__bbLastRun);
};

const assertReplays = (run: LastRun, label: string): void => {
  assert.ok(manifest);
  assert.equal(run.contentHash, manifest.contentHash, `${label}: transcript is for the served manifest`);
  assert.equal(run.frames.length, 600, `${label}: 600 samples`);
  run.frames.forEach((frame, i) => assert.equal(frame.sample, i));
  const replay = replayRun(manifest, run.frames);
  assert.ok(replay.ok, `${label}: replay accepted`);
  assert.deepEqual(replay.summary, run.summary, `${label}: identical summary`);
  assert.equal(replay.summary.finalStateHash, run.summary.finalStateHash);
};

describe('game rounds in the browser', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    const response = await fetch(`${base}/api/bootstrap`, { headers: { cookie: 'u=boot' } });
    const boot = (await response.json()) as BootstrapResponse;
    manifest = boot.challenge?.manifest ?? null;
    assert.ok(manifest, 'the harness serves a challenge');
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('replays a keyboard-played ranked round identically and survives rotation (G12)', async () => {
    const { page, errors, close } = await openGame('touch=0', 'g12player');
    try {
      await page.click('.launch-play');
      await waitForScreen(page, 'Countdown');
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'ranked');
      await waitForScreen(page, 'Playing', 8_000);
      const script: [string, number][] = [
        ['ArrowUp', 900],
        ['ArrowLeft', 700],
        ['ArrowDown', 1500],
        ['ArrowRight', 2200],
        ['ArrowUp', 1100],
      ];
      for (const [key, ms] of script) {
        await page.keyboard.down(key);
        await page.waitForTimeout(ms);
        await page.keyboard.up(key);
      }
      await page.keyboard.press('Space');
      await page.keyboard.down('KeyD');
      await page.keyboard.down('KeyS');
      await page.waitForTimeout(1200);
      await page.keyboard.up('KeyD');
      await page.keyboard.up('KeyS');

      // Rotate mid-round: same round, same world, new canvas size.
      const before = await page.evaluate(() => {
        const g = globalThis as unknown as { __bbScene: { worldView(): { width: number; height: number } }; __bbCanvasSize(): number; __bbRuntime: { driver: { game: { state: { tick: number } } } } };
        return { view: g.__bbScene.worldView(), canvas: g.__bbCanvasSize(), tick: g.__bbRuntime.driver.game.state.tick };
      });
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(600);
      const after = await page.evaluate(() => {
        const g = globalThis as unknown as { __bbScene: { worldView(): { width: number; height: number } }; __bbCanvasSize(): number; __bbRuntime: { driver: { game: { state: { tick: number } } } } };
        return { view: g.__bbScene.worldView(), canvas: g.__bbCanvasSize(), tick: g.__bbRuntime.driver.game.state.tick };
      });
      assert.equal(await page.evaluate(() => document.getElementById('app')?.dataset.screen), 'Playing');
      assert.deepEqual(after.view, before.view, 'the whole 24 x 24 world stays in view');
      assert.ok(after.canvas !== before.canvas, `canvas resized (${before.canvas} -> ${after.canvas})`);
      assert.ok(after.tick > before.tick, 'the round kept running');

      const run = await lastRun(page);
      assert.equal(run.mode, 'ranked');
      assert.equal(run.endedEarly, false);
      assertReplays(run, 'ranked keyboard round');
      assert.ok(run.frames.some((f) => f.build), 'the build press was recorded');
      assert.ok(run.frames.filter((f) => f.direction !== 256).length > 60, 'movement was recorded');
      await waitForScreen(page, 'ResultsUnranked', 20_000).catch(() => undefined);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('gives identical results at 30, 60 and 120 frames a second (G13)', async () => {
    const runs = await Promise.all(
      [30, 60, 120].map(async (fps) => {
        const { page, errors, close } = await openGame(`touch=0&autopilot=1&fps=${fps}`, 'none', { width: 600, height: 600 });
        try {
          await page.click('.launch-play');
          const run = await lastRun(page);
          assert.deepEqual(errors, [], `${fps} fps console errors`);
          return { fps, run };
        } finally {
          await close();
        }
      })
    );
    for (const { fps, run } of runs) {
      assert.equal(run.mode, 'practice');
      assertReplays(run, `${fps} fps`);
    }
    const [first, ...rest] = runs;
    assert.ok(first);
    assert.ok(first.run.summary.bridgesBuilt === 1 && first.run.summary.score >= 20, `the scripted route played out (${first.run.summary.score})`);
    for (const other of rest) {
      assert.deepEqual(other.run.frames, first.run.frames, `${other.fps} fps transcript matches ${first.fps} fps`);
      assert.deepEqual(other.run.summary, first.run.summary);
    }
  });
});
