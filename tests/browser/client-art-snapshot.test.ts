/**
 * Map snapshots in the real page (art lane), run by `npm run test:browser`:
 * the 3/4 diorama replaces the instant flat preview on the feed card at
 * 288 and 700 px wide, on the training-river card, and in small archive
 * thumbnails, without console errors, without loading Phaser, and the
 * flat preview still stands if the diorama chunk can't load. On a post
 * without a daily, the preview shows the map the primary button plays.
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

const control = (query: string): Promise<Response> => fetch(`${base}/__ctl?${query}`);

type Opened = { context: BrowserContext; page: Page; errors: string[]; requests: string[] };

const open = async (path: string, size: { width: number; height: number }, block?: RegExp): Promise<Opened> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 2 });
  await context.addCookies([{ name: 'u', value: 'ann', url: base }]);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: null, helpSeen: true }));
    } catch {
      // Storage unavailable: help shows once.
    }
  });
  if (block) await context.route(block, (route) => route.abort());
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  return { context, page, errors, requests };
};

type Picture = { art: string; css: number; px: number; colours: number; water: boolean; lit: boolean };

/** What a preview canvas shows: which renderer, its size, and how varied its pixels are. */
const picture = (page: Page, selector: string): Promise<Picture> =>
  page.evaluate((sel) => {
    const c = document.querySelector(sel) as HTMLCanvasElement;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    const colours = new Set<number>();
    let water = false;
    let lit = false;
    for (let i = 0; i < data.length; i += 4 * 7) {
      const [r, g, b, a] = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
      if (a < 200) continue;
      colours.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (b > r + 40 && b > g) water = true;
      if (r > 200 && g > 180 && b > 140) lit = true;
    }
    return { art: c.dataset.art ?? '', css: c.getBoundingClientRect().width, px: c.width, colours: colours.size, water, lit };
  }, selector);

const waitForDiorama = (page: Page, selector: string): Promise<unknown> =>
  page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((c) => (c as HTMLCanvasElement).dataset.art === 'diorama'), selector, { timeout: 20_000 });

describe('map snapshots in the browser', { skip, concurrency: false }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  for (const size of [{ width: 288, height: 480 }, { width: 700, height: 520 }]) {
    it(`paints the 3/4 diorama on the feed card at ${size.width} px without Phaser`, async () => {
      const { context, page, errors, requests } = await open('/splash.html?nav=0', size);
      try {
        await waitForDiorama(page, 'canvas.map-preview');
        const shot = await picture(page, 'canvas.map-preview');
        assert.equal(shot.art, 'diorama');
        assert.ok(shot.css >= 120, `a readable size (${shot.css}px)`);
        assert.equal(shot.px, Math.round(shot.css * 2), 'sharp at the device pixel ratio');
        assert.ok(shot.colours > 120, `shaded, not flat (${shot.colours} colours)`);
        assert.ok(shot.water && shot.lit, 'water and sunlit highlights are drawn');
        assert.ok(!requests.some((path) => path.includes('phaser')), 'the feed card never loads Phaser');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }

  it('paints the training river and small archive thumbnails as dioramas too', async () => {
    await control('post=probe');
    try {
      const card = await open('/splash.html?nav=0', { width: 288, height: 480 });
      try {
        await waitForDiorama(card.page, 'canvas.map-preview');
        assert.ok((await picture(card.page, 'canvas.map-preview')).colours > 120);
        assert.deepEqual(card.errors, []);
      } finally {
        await card.context.close();
      }
    } finally {
      await control('post=daily');
    }
    await control('archive=1');
    const { context, page, errors } = await open('/game.html', { width: 390, height: 844 });
    try {
      await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
      await page.click('.launch-more .btn:has-text("Leaderboard")');
      await page.click('#tab-archive');
      await page.waitForSelector('canvas.archive-thumb');
      await waitForDiorama(page, 'canvas.archive-thumb');
      const thumb = await picture(page, 'canvas.archive-thumb[data-art="diorama"]');
      assert.ok(thumb.css < 130, `a small thumbnail (${thumb.css}px)`);
      assert.ok(thumb.colours > 60 && thumb.water, `still legible (${thumb.colours} colours)`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('previews the map the primary button plays on a post without a daily', async () => {
    // A past day is offered: its own map and date, practice only.
    await control('post=probe&map=oxbow-bend');
    try {
      const card = await open('/splash.html?nav=0', { width: 288, height: 480 });
      try {
        await card.page.waitForFunction(() => /practice only/.test(document.querySelector('.preview-tag')?.textContent ?? ''), null, { timeout: 15_000 });
        assert.match((await card.page.textContent('.play')) ?? '', /Practice “Oxbow Bend”/);
        assert.match((await card.page.getAttribute('canvas.map-preview', 'aria-label')) ?? '', /Map of Oxbow Bend/);
        assert.deepEqual(card.errors, []);
      } finally {
        await card.context.close();
      }
      const screen = await open('/game.html', { width: 390, height: 844 });
      try {
        await screen.page.waitForFunction(() => /practice only/.test(document.querySelector('.error-preview figcaption, .preview-tag')?.textContent ?? ''), null, { timeout: 15_000 });
        assert.match((await screen.page.getAttribute('canvas.map-preview', 'aria-label')) ?? '', /Map of Oxbow Bend/);
        assert.deepEqual(screen.errors, []);
      } finally {
        await screen.context.close();
      }
      // No past day on offer: the training river, tagged as such.
      await control('dayIndex=0');
      const plain = await open('/splash.html?nav=0', { width: 288, height: 480 });
      try {
        await plain.page.waitForFunction(() => /Practice on the training river/.test(document.querySelector('.play')?.textContent ?? ''));
        await plain.page.waitForTimeout(500);
        assert.match((await plain.page.textContent('.preview-tag')) ?? '', /^\s*Training river\s*$/);
        assert.equal(await plain.page.getAttribute('canvas.map-preview', 'aria-label'), 'The training river map');
        assert.deepEqual(plain.errors, []);
      } finally {
        await plain.context.close();
      }
    } finally {
      await control('post=daily&map=m0&dayIndex=1');
    }
  });

  it('keeps the flat preview when the diorama chunk cannot load', async () => {
    // The card needs only its entry and shared chunk; every lazy chunk is refused.
    const { context, page, errors } = await open('/splash.html?nav=0', { width: 288, height: 480 }, /\/(?!default|storage)[^/]+\.js$/);
    try {
      await page.waitForFunction(() => (document.querySelector('canvas.map-preview') as HTMLCanvasElement | null)?.dataset.art === 'flat');
      await page.waitForTimeout(800);
      const shot = await picture(page, 'canvas.map-preview');
      assert.equal(shot.art, 'flat', 'the instant picture stays');
      assert.ok(shot.water, 'and still shows the map');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
