/** Real heavy-map rendering regressions; all platform calls stay in the local fake harness. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type * as Phaser from 'phaser';
import { chromium, type Browser } from 'playwright-core';
import type { LiveRuntime } from '../../src/client/live/runtime.ts';
import type { SceneRuntime } from '../../src/client/game/scene-runtime.ts';
import type { RenderSurface } from '../../src/client/game/surface.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let harness: ChildProcess | undefined;
let browser: Browser;
let base = '';
type ProbeScene = Phaser.Scene & {
  runtime: SceneRuntime;
  beaver: Phaser.GameObjects.Image;
  talls: { sway: boolean; img: Phaser.GameObjects.Image }[];
  ripples: { img: Phaser.GameObjects.Image }[];
  particles: { img: Phaser.GameObjects.Image }[];
};
type Debug = {
  __bbScene: ProbeScene;
  __bbRender: RenderSurface;
  __sorts: number[];
};

describe('heavy daily mobile rendering', { skip: !existsSync(CHROME) }, () => {
  before(async () => {
    harness = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', 'scripts/preview-challenge.ts', '--map', 'hearth-meadow', '--bots', '7', '--bot-skill', 'mixed'],
      {
        cwd: ROOT,
        env: { ...process.env, PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    base = await new Promise<string>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(output)), 20_000);
      harness!.stdout!.on('data', (b: Buffer) => {
        output += b.toString();
        const match = /http:\/\/localhost:(\d+)\/splash.html/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(`http://localhost:${match[1]}`);
        }
      });
      harness!.stderr!.on('data', (b: Buffer) => {
        output += b.toString();
      });
      harness!.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`harness exited ${code}: ${output}`));
      });
    });
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });
  after(async () => {
    await browser?.close();
    harness?.kill('SIGTERM');
  });

  for (const kind of ['phone', 'landscape-performance', 'desktop', 'live-eight'] as const) {
    it(`${kind}: preserves actor size, limits rendering, and sheds real work on the 96-log daily`, async () => {
      const desktop = kind === 'desktop';
      const performanceMode = kind === 'landscape-performance';
      const live = kind === 'live-eight';
      if (live) await fetch(`${base}/__race?in=12000`);
      const context = await browser.newContext({
        viewport: desktop ? { width: 1280, height: 900 } : performanceMode ? { width: 844, height: 390 } : { width: 390, height: 844 },
        deviceScaleFactor: desktop ? 2 : 3,
        hasTouch: !desktop,
        isMobile: !desktop,
      });
      try {
        await context.addCookies([{ name: 'u', value: live ? 'perf-player' : 'none', url: base }]);
        await context.addInitScript(
          (performance) =>
            localStorage.setItem(
              'bb:settings',
              JSON.stringify({
                sound: false,
                reducedMotion: false,
                helpSeen: true,
                performance,
              })
            ),
          performanceMode
        );
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${base}/game.html${live ? '?livepilot=chase' : ''}`, {
          waitUntil: 'networkidle',
        });
        await page.click(live ? '.launch-play' : '.launch-more .launch-tile:has-text("Practice")');
        await page.waitForFunction((live) => document.getElementById('app')?.dataset.screen === (live ? 'LivePlaying' : 'Playing'), live, { timeout: 30_000 });
        await page.waitForTimeout(1500);
        const initial = await page.evaluate(() => {
          const d = globalThis as unknown as Debug;
          const s = d.__bbScene;
          const textures = s.game.textures
            .getTextureKeys()
            .filter((k) => k.startsWith('bb-beaver'))
            .map((k) => s.textures.get(k));
          const list = s.sys.displayList as unknown as {
            sortChildrenFlag: boolean;
            depthSort(): void;
          };
          const original = list.depthSort.bind(list);
          d.__sorts = [];
          list.depthSort = () => {
            d.__sorts.push(Number(list.sortChildrenFlag));
            original();
          };
          const TimeStep = s.game.loop.constructor as typeof Phaser.Core.TimeStep;
          const capped: number[] = [];
          for (const hz of [60, 90, 120, 144]) {
            const probe = new TimeStep(s.game, {
              smoothStep: false,
              limit: 60,
            });
            let callbacks = 0;
            probe.callback = () => {
              callbacks++;
            };
            for (let i = 0; i <= hz; i++) probe.stepLimitFPS((i * 1000) / hz);
            capped.push(callbacks);
            probe.destroy();
          }
          return {
            renderer: s.game.renderer.type,
            sceneObjects: s.children.list.length,
            terrain: [s.textures.get('bb-terrain').source[0]!.width, s.textures.get('bb-terrain').source[0]!.height],
            decorativeTextures: s.textures.getTextureKeys().filter((k) => /^bb-(cloud|mote|caustic|ripple|glow)/.test(k)),
            logs: s.runtime.session.manifest.logs.length,
            fps: s.game.loop.fpsLimit,
            quality: d.__bbRender.quality,
            actors: textures.length,
            actorBytes: textures.reduce((n, t) => n + t.source[0]!.width * t.source[0]!.height * 4, 0),
            hatBytes: s.textures.exists('bb-hats')
              ? s.textures.get('bb-hats').source[0]!.width * s.textures.get('bb-hats').source[0]!.height * 4
              : 0,
            frame: [s.beaver.frame.width, s.beaver.frame.height],
            bodyWidth: s.beaver.displayWidth,
            capped,
            lighting: getComputedStyle(document.querySelector('.play-game')!, '::after').content,
          };
        });
        assert.equal(initial.logs, 96);
        assert.equal(initial.fps, performanceMode ? 30 : 0);
        assert.deepEqual(initial.frame, desktop ? [160, 148] : [80, 74]);
        assert.ok(Math.abs(initial.bodyWidth - 136) < 5, `same world-size beaver: ${initial.bodyWidth}`);
        assert.equal(initial.actors, 1);
        assert.equal(initial.actorBytes, (desktop ? 1280 * 1036 : 640 * 518) * 4);
        if (live) {
          assert.ok(initial.hatBytes > 0 && initial.hatBytes <= 320 * 304 * 4, `compact hats bytes: ${initial.hatBytes}`);
        }
        assert.equal(initial.lighting, 'none');
        assert.ok(
          initial.capped.every((n) => n >= 58 && n <= 60),
          `60 cap at 60/90/120/144 Hz: ${initial.capped}`
        );
        if (!desktop) {
          assert.ok(initial.renderer === 1 || initial.renderer === 2, `mobile uses GPU WebGL when available: ${initial.renderer}`);
          assert.deepEqual(initial.terrain, [768, 768]);
          assert.deepEqual(initial.decorativeTextures, []);
          assert.ok(initial.sceneObjects < (live ? 450 : 300));
        }
        await page.waitForTimeout(1200);
        const idle = await page.evaluate(() => (globalThis as unknown as Debug).__sorts);
        if (!live) assert.ok(idle.reduce((a, b) => a + b, 0) <= 2, `idle sort requests ${idle}`);
        const low = await page.evaluate(async () => {
          const d = globalThis as unknown as Debug;
          const now = performance.now();
          for (let t = 0; t < 10_000; t += 20) d.__bbRender.frame(now + t);
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          return {
            quality: d.__bbRender.quality,
            fps: d.__bbScene.game.loop.fpsLimit,
          };
        });
        assert.deepEqual(low, { quality: 'low', fps: 30 });
        await page.waitForTimeout(300);
        const reduced = await page.evaluate(() => {
          const s = (globalThis as unknown as Debug).__bbScene;
          return {
            swaying: s.talls.filter((t) => t.sway && t.img.rotation !== 0).length,
            ripples: s.ripples.filter((r) => r.img.visible).length,
            field: document.querySelector('.play-game')!.getBoundingClientRect().toJSON(),
          };
        });
        if (live) {
          const revisions = await page.evaluate(() => {
            const r = (globalThis as unknown as Debug).__bbScene.runtime as LiveRuntime;
            const now = r.session.clock.now();
            r.frame(now);
            const before = r.driver.game;
            r.frame(now);
            const reused = before === r.driver.game;
            const direction = r.table.sampleFor(1, 0)?.direction === 0 ? 64 : 0;
            const rollbacks = r.sim.rollbacks;
            r.table.set(1, 0, direction, false, true);
            r.frame(now);
            return { reused, corrected: before !== r.driver.game, rollback: r.sim.rollbacks > rollbacks };
          });
          assert.deepEqual(revisions, { reused: true, corrected: true, rollback: true });
        }
        assert.equal(reduced.swaying, 0);
        assert.equal(reduced.ripples, 0);
        assert.deepEqual(errors, []);
        if (process.env.BB_SHOTS_DIR) {
          mkdirSync(process.env.BB_SHOTS_DIR, { recursive: true });
          await page.screenshot({
            path: `${process.env.BB_SHOTS_DIR}/${kind}.png`,
          });
        }
        console.log(
          JSON.stringify({
            kind,
            ...initial,
            idleSorts: idle.reduce((a, b) => a + b, 0),
            low,
            reduced,
          })
        );
      } finally {
        await context.close();
      }
    });
  }
});
