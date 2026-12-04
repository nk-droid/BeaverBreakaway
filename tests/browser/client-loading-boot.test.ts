/**
 * The loading screens in the real page (art lane), run by `npm run test:browser`:
 * game.html paints the valley, the card and the walking beaver before any
 * script runs; the shell drives that same scene (never re-inserted, so the
 * beaver never restarts) through its real steps to done, pre-painting the
 * textures so the round starts from them; reduced motion keeps the beaver
 * still; a slow load says so after about 8 s and a failed one ends on the
 * same card style with Try again; and the feed card shows a skeleton in
 * the shape of the card it becomes, without Phaser.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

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

const control = async (query: string): Promise<void> => {
  const response = await fetch(`${base}/__ctl?${query}`);
  assert.equal(response.status, 200);
};

type Opened = { context: BrowserContext; page: Page; errors: string[]; requests: string[] };

const open = async (
  path: string,
  size: { width: number; height: number },
  options: { js?: boolean; osReduce?: boolean; settingReduce?: boolean | null } = {}
): Promise<Opened> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({
    viewport: size,
    deviceScaleFactor: 1,
    javaScriptEnabled: options.js !== false,
    reducedMotion: options.osReduce ? 'reduce' : 'no-preference',
  });
  await context.addCookies([{ name: 'u', value: 'ann', url: base }]);
  await context.addInitScript((reduced) => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: reduced, helpSeen: true }));
    } catch {
      // Storage unavailable: help shows once.
    }
  }, options.settingReduce ?? null);
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.goto(`${base}${path}`, { waitUntil: options.js === false ? 'load' : 'commit' });
  return { context, page, errors, requests };
};

const screen = (page: Page, name: string, timeout = 30_000) =>
  page.waitForFunction((n) => document.getElementById('app')?.dataset.screen === n, name, { timeout });

/** Running CSS animations inside the hauler (the beaver, its logs and the path). */
const haulerAnimations = (page: Page, scope = '.hauler'): Promise<number> =>
  page.evaluate((sel) => {
    const hauler = document.querySelector(sel);
    return hauler ? hauler.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length : -1;
  }, scope);

describe('loading screens in the browser', { skip, concurrency: false }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await control('delay=0&fail=0').catch(() => undefined);
    await browser?.close();
    await stopHarness();
  });

  it('paints the valley, the card and the walking beaver before any script runs', async () => {
    for (const size of [
      { width: 390, height: 844 },
      { width: 844, height: 390 },
      { width: 1440, height: 900 },
    ]) {
      const { context, page } = await open('/game.html', size, { js: false });
      try {
        const scene = await page.evaluate(() => {
          const rect = (sel: string) => (document.querySelector(sel) as Element).getBoundingClientRect();
          const valley = rect('.boot-valley');
          const card = rect('.boot-card');
          const doc = document.documentElement;
          return {
            shell: document.getElementById('app')?.classList.contains('shell') ?? false,
            title: document.querySelector('.boot-title')?.textContent,
            valley: { w: valley.width, h: valley.height },
            card: { top: card.top, bottom: card.bottom, left: card.left, right: card.right },
            beaver: rect('.h-beaver').width,
            steps: [...document.querySelectorAll('.boot-steps li')].map((li) => li.textContent),
            scroll: doc.scrollHeight > doc.clientHeight || doc.scrollWidth > doc.clientWidth,
          };
        });
        const name = `${size.width}x${size.height}`;
        assert.equal(scene.shell, false, `${name}: nothing has run`);
        assert.equal(scene.title, 'Loading the river…');
        assert.deepEqual(scene.valley, { w: size.width, h: size.height }, `${name}: the valley fills the view`);
        assert.ok(scene.card.top >= 0 && scene.card.left >= 0 && scene.card.bottom <= size.height && scene.card.right <= size.width, `${name}: the card fits (${JSON.stringify(scene.card)})`);
        assert.ok(scene.beaver >= 60, `${name}: the beaver is drawn`);
        assert.deepEqual(scene.steps, ['Joining the river', 'Getting the game ready', 'Painting the valley']);
        assert.equal(scene.scroll, false);
        assert.ok((await haulerAnimations(page)) >= 8, `${name}: the beaver walks, its legs, tail and logs move and the path scrolls`);
      } finally {
        await context.close();
      }
    }
  });

  it('drives that same scene through every step to done, pre-painting the round, and starts from the painted textures', async () => {
    await control('delay=1200&fail=0');
    if (!browser) throw new Error('no browser');
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    await context.addCookies([{ name: 'u', value: 'ann', url: base }]);
    await context.addInitScript(() => {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: null, helpSeen: true }));
      type Log = { states: string[]; bar: number[]; node: Element | null; beaverStart: number | null; removedOn: string | null; launchAt: number | null };
      const log: Log = { states: [], bar: [], node: null, beaverStart: null, removedOn: null, launchAt: null };
      (globalThis as unknown as { __boot: Log }).__boot = log;
      const screen = (): string => document.getElementById('app')?.dataset.screen ?? 'none';
      new MutationObserver((records) => {
        const scene = document.querySelector('.boot');
        if (scene && !log.node) {
          log.node = scene;
          // The walk's start time, once the first frame has started it.
          const read = (): void => {
            const start = scene.querySelector('.h-beaver')?.getAnimations()[0]?.startTime;
            if (start === null || start === undefined) requestAnimationFrame(read);
            else log.beaverStart = Number(start);
          };
          requestAnimationFrame(read);
        }
        if (log.node && !log.node.isConnected && log.removedOn === null) log.removedOn = screen();
        for (const r of records) {
          const el = r.target as HTMLElement;
          if (r.type !== 'attributes') continue;
          if (r.attributeName === 'data-state' && el.dataset.step) log.states.push(`${el.dataset.step}:${el.dataset.state}@${screen()}`);
          if (r.attributeName === 'aria-valuenow' && screen() === 'Loading') log.bar.push(Number(el.getAttribute('aria-valuenow')));
          if (r.attributeName === 'data-screen' && el.dataset.screen === 'Launch' && log.launchAt === null) log.launchAt = performance.now();
        }
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state', 'aria-valuenow', 'data-screen'] });
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    try {
      // The solo ranked start (the harness switch): today's ranked play is otherwise a live race (D-037).
      await page.goto(`${base}/game.html?touch=0&ranked=solo`, { waitUntil: 'commit' });
      await screen(page, 'Loading');
      await page.waitForFunction(() => (globalThis as unknown as { __boot: { beaverStart: number | null } }).__boot.beaverStart !== null);
      const during = await page.evaluate(() => {
        const log = (globalThis as unknown as { __boot: { node: Element | null; beaverStart: number | null } }).__boot;
        const scene = document.querySelector('.boot');
        return {
          same: scene !== null && scene === log.node,
          inMain: scene?.closest('main') !== null,
          start: Number(scene?.querySelector('.h-beaver')?.getAnimations()[0]?.startTime ?? -2),
          first: log.beaverStart,
          topbar: getComputedStyle(document.querySelector('.topbar') as Element).visibility,
        };
      });
      assert.equal(during.same, true, 'the shell drives the first-paint scene in place');
      assert.equal(during.inMain, false, 'it is never moved into the stage');
      assert.equal(during.start, during.first, 'the beaver’s walk was never restarted');
      assert.equal(during.topbar, 'hidden', 'the top bar waits under the scene');
      await screen(page, 'Launch');
      const log = await page.evaluate(() => {
        const l = (globalThis as unknown as { __boot: { states: string[]; bar: number[]; removedOn: string | null; launchAt: number | null } }).__boot;
        const paint = performance.getEntriesByName('bb-prepaint')[0];
        return { ...l, prepaintEnd: paint ? paint.startTime + paint.duration : null, boot: document.querySelector('.boot') !== null };
      });
      for (const step of ['join', 'game', 'paint']) assert.ok(log.states.includes(`${step}:done@Loading`), `${step} finished while loading (${log.states.join(', ')})`);
      assert.ok(log.states.indexOf('paint:active@Loading') > log.states.indexOf('game:done@Loading'), 'painting starts once the game is in');
      assert.equal(Math.max(...log.bar), 100, 'the bar reaches the end');
      assert.ok(log.bar.every((v, i, all) => i === 0 || v >= all[i - 1]!), `the bar only moves forward (${log.bar.join(', ')})`);
      assert.equal(log.removedOn, 'Launch', 'the scene leaves only when Launch is drawn (no blank frame)');
      assert.equal(log.boot, false);
      assert.ok(log.prepaintEnd !== null && log.launchAt !== null && log.prepaintEnd <= log.launchAt, 'the textures were painted before Launch');

      await control('delay=0');
      await page.click('.launch-play');
      await screen(page, 'Countdown');
      await page.waitForFunction(() => performance.getEntriesByName('bb-scene-art').length > 0, null, { timeout: 20_000 });
      const art = await page.evaluate(() => (performance.getEntriesByName('bb-scene-art')[0] as PerformanceMeasure).detail as { prepainted: boolean });
      assert.equal(art.prepainted, true, 'the round starts from the pre-painted textures');
      assert.equal(await page.evaluate(() => performance.getEntriesByName('bb-prepaint').length), 1, 'nothing was painted twice');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await control('delay=0');
    }
  });

  it('keeps the beaver still under reduced motion, before and after the script', async () => {
    const noScript = await open('/game.html', { width: 390, height: 844 }, { js: false, osReduce: true });
    try {
      assert.equal(await haulerAnimations(noScript.page), 0, 'the system setting stops it from the first frame');
      assert.equal(await noScript.page.isVisible('.h-beaver'), true, 'in its standing pose');
    } finally {
      await noScript.context.close();
    }
    await control('delay=2500&fail=0');
    const setting = await open('/game.html', { width: 390, height: 844 }, { settingReduce: true });
    try {
      await screen(setting.page, 'Loading');
      assert.equal(await haulerAnimations(setting.page), 0, 'the in-game setting stops it too');
      await setting.page.waitForSelector('.boot-steps li[data-step="game"][data-state="done"]', { timeout: 10_000 });
      assert.equal(await haulerAnimations(setting.page), 0, 'and stays still while the steps move on');
      await screen(setting.page, 'Launch');
      assert.deepEqual(setting.errors, []);
    } finally {
      await setting.context.close();
      await control('delay=0');
    }
  });

  it('says a slow load is slow after about 8 s, and ends a failed one on the same card with Try again', async () => {
    await control('delay=10000&fail=0');
    const { context, page, errors } = await open('/game.html', { width: 390, height: 844 });
    try {
      await screen(page, 'Loading');
      const shown = (sel: string) => page.evaluate((s) => getComputedStyle(document.querySelector(s) as Element).visibility === 'visible', sel);
      assert.equal(await shown('.boot-slow'), false, 'not at first');
      await page.waitForTimeout(8_900);
      assert.equal(await shown('.boot-slow'), true, 'the note shows by 9 s');
      assert.equal(await shown('.boot-tip'), false, 'in the tip’s place');
      assert.match((await page.textContent('.boot-slow')) ?? '', /Still loading… slow connection\?/);
      // The answer, when it comes, is a failure (and so are the client's retries).
      await control('fail=1&delay=0');
      await screen(page, 'RecoverableError', 20_000);
      assert.equal(await page.getAttribute('.page-error', 'data-kind'), 'bootstrap');
      assert.equal(await page.isVisible('.page-error .error-hauler .hauler'), true, 'the resting beaver and its logs');
      assert.equal(await haulerAnimations(page, '.page-error .hauler'), 0, 'stopped');
      assert.match((await page.textContent('.page-error .btn-primary')) ?? '', /Try again/);
      await control('fail=0&delay=600');
      await page.click('.page-error .btn-primary');
      await screen(page, 'Loading');
      assert.equal(await page.isVisible('.page-loading .boot-card .hauler'), true, 'the retry shows the same card');
      await screen(page, 'Launch');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await control('delay=0&fail=0');
    }
  });

  it('shows the feed card as a skeleton of itself until bootstrap answers, without Phaser', async () => {
    for (const size of [
      { width: 288, height: 480 },
      { width: 700, height: 520 },
    ]) {
      const name = `${size.width}x${size.height}`;
      const first = await open('/splash.html?nav=0', size, { js: false });
      let skeleton: { w: number; h: number; x: number; y: number };
      try {
        skeleton = await first.page.evaluate(() => {
          const r = (document.querySelector('.preview-skeleton') as Element).getBoundingClientRect();
          return { w: r.width, h: r.height, x: r.x, y: r.y };
        });
        assert.ok(skeleton.w >= 96 && Math.abs(skeleton.w - skeleton.h) < 1, `${name}: a square map placeholder (${JSON.stringify(skeleton)})`);
        assert.equal(await first.page.getAttribute('.card', 'data-loading'), '');
      } finally {
        await first.context.close();
      }
      await control('delay=1500&fail=0');
      const live = await open('/splash.html?nav=0', size);
      try {
        await live.page.waitForSelector('.card[data-loading] .preview-skeleton', { timeout: 10_000 });
        const mounted = await live.page.evaluate(() => {
          const r = (document.querySelector('.preview-skeleton') as Element).getBoundingClientRect();
          return { w: r.width, h: r.height, x: r.x, y: r.y };
        });
        assert.deepEqual(mounted, skeleton, `${name}: the script mounts the card without moving the skeleton`);
        await live.page.waitForSelector('canvas.map-preview:not([hidden])', { timeout: 15_000 });
        const drawn = await live.page.evaluate(() => {
          const r = (document.querySelector('canvas.map-preview') as Element).getBoundingClientRect();
          return { w: r.width, x: r.x, y: r.y, loading: document.querySelector('.card')?.hasAttribute('data-loading'), skeleton: document.querySelector('.preview-skeleton') !== null };
        });
        assert.equal(drawn.loading, false);
        assert.equal(drawn.skeleton, false, 'the map takes the placeholder’s place');
        assert.ok(Math.abs(drawn.w - skeleton.w) <= 2 && Math.abs(drawn.x - skeleton.x) <= 2 && Math.abs(drawn.y - skeleton.y) <= 2, `${name}: at the same place and size (${JSON.stringify(drawn)} vs ${JSON.stringify(skeleton)})`);
        assert.ok(!live.requests.some((path) => path.includes('phaser')), 'the feed card never loads Phaser');
        assert.deepEqual(live.errors, []);
      } finally {
        await live.context.close();
        await control('delay=0');
      }
    }
  });
});
