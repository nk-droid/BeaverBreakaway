/**
 * The results screen in the real page (art lane), run by `npm run test:browser`:
 * Watch replay animates the round on the device and ends at its final tick
 * with the final score; it can pause, scrub and change speed; reduced
 * motion keeps the route still instead; the screen fits every adaptive size
 * without scrolling; and a round that ends with logs on the beaver's back
 * says so.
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

/** Plays an autopilot practice round for `ms`, ends it, and waits for the results. */
const practiceResults = async (
  route: '1' | 'hoard',
  ms: number,
  reducedMotion: boolean | null,
  size = { width: 1280, height: 800 }
): Promise<{ page: Page; errors: string[]; close(): Promise<void> }> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: 'none', url: base }]);
  await context.addInitScript((reduced) => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: reduced, helpSeen: true }));
    } catch {
      // Storage unavailable: help shows once.
    }
  }, reducedMotion);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/game.html?touch=0&autopilot=${route}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  // Logged out, the main button races live as a guest (D-046); practice is the Practice tile.
  await page.click('.launch-more .launch-tile:has-text("Practice")');
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 30_000 });
  await page.waitForFunction((want) => ((globalThis as unknown as { __bbRuntime?: { driver: { game: { state: { tick: number } } } } }).__bbRuntime?.driver.game.state.tick ?? 0) >= want, (ms * 30) / 1000, { timeout: ms + 30_000 });
  await page.click('.end-btn');
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'ResultsLocal', null, { timeout: 20_000 });
  return { page, errors, close: () => context.close() };
};

type Stage = { replay: string; tick: number; score: number; routeHidden: boolean; replayHidden: boolean };
const stage = (page: Page): Promise<Stage> =>
  page.evaluate(() => {
    const s = document.querySelector('.route-stage') as HTMLElement;
    return {
      replay: s.dataset.replay ?? '',
      tick: Number(s.dataset.tick ?? -1),
      score: Number(s.dataset.score ?? -1),
      routeHidden: (s.querySelector('.result-route') as HTMLElement).hidden === true,
      replayHidden: (s.querySelector('.replay-canvas') as HTMLElement).hidden === true,
    };
  });

/** The last tick the round played, from the transcript the page kept. */
const lastTick = (page: Page): Promise<number> =>
  page.evaluate(() => (globalThis as unknown as { __bbLastRun: { frames: unknown[] } }).__bbLastRun.frames.length * 3 - 1);

const SIZES = ['360x740', '390x844', '844x390', '768x1024', '820x1180', '1024x768', '1180x820', '1024x700', '1280x800', '1440x900', '1920x1080', '1710x950'];

describe('results screen in the browser', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('watches the replay to the final tick and score, and pauses, scrubs and changes speed', async () => {
    const { page, errors, close } = await practiceResults('1', 14_000, null);
    try {
      const final = Number(await page.textContent('.result-number'));
      const end = await lastTick(page);
      assert.equal((await stage(page)).replay, 'idle');
      await page.click('.replay-watch');
      await page.waitForFunction(() => (document.querySelector('.route-stage') as HTMLElement).dataset.replay === 'playing');
      const early = await stage(page);
      assert.equal(early.routeHidden, true, 'the replay canvas takes over from the static route');
      assert.equal(early.replayHidden, false);
      await page.waitForTimeout(700);
      const later = await stage(page);
      assert.ok(later.tick > early.tick, `the beaver moves (${early.tick} -> ${later.tick})`);
      await page.waitForFunction(() => (document.querySelector('.route-stage') as HTMLElement).dataset.replay === 'ended', null, { timeout: 20_000 });
      const done = await stage(page);
      assert.equal(done.tick, end, 'it ends where the round ended');
      assert.equal(done.score, final, 'with the final score');
      assert.equal(await page.textContent('.replay-banked'), String(final));

      // Scrub back, play, pause, and change speed.
      await page.evaluate(() => {
        const scrub = document.querySelector('.replay-scrub') as HTMLInputElement;
        scrub.value = '30';
        scrub.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const scrubbed = await stage(page);
      assert.equal(scrubbed.tick, 30);
      assert.equal(scrubbed.replay, 'paused');
      assert.equal(scrubbed.score, 0, 'nothing banked one second in');
      await page.click('.replay-speed');
      assert.equal(await page.textContent('.replay-speed'), '8×');
      await page.click('.replay-toggle');
      await page.waitForTimeout(300);
      assert.ok((await stage(page)).tick > 30, 'play resumes from the scrubbed point');
      await page.click('.replay-toggle');
      const paused = await stage(page);
      await page.waitForTimeout(300);
      assert.equal((await stage(page)).tick, paused.tick, 'pause holds');
      await page.click('.replay-done');
      const back = await stage(page);
      assert.equal(back.replay, 'idle');
      assert.equal(back.routeHidden, false, 'Route returns to the static map');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('keeps the route still under reduced motion', async () => {
    const { page, errors, close } = await practiceResults('1', 8_000, true);
    try {
      const end = await lastTick(page);
      await page.click('.replay-watch');
      await page.waitForTimeout(400);
      const first = await stage(page);
      await page.waitForTimeout(600);
      const second = await stage(page);
      assert.equal(first.replay, 'static');
      assert.equal(first.routeHidden, false, 'the static route stays');
      assert.equal(first.replayHidden, true, 'nothing animates');
      assert.equal(second.tick, first.tick);
      assert.equal(first.tick, end);
      assert.equal(await page.isVisible('.replay-note'), true);
      assert.equal(await page.evaluate(() => document.querySelector('.result-number')?.classList.contains('is-counting')), false, 'no count-up');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('fits every adaptive size without scrolling, with the cards and the minute', async () => {
    const { page, errors, close } = await practiceResults('1', 12_000, null, { width: 390, height: 844 });
    try {
      for (const name of SIZES) {
        const [width, height] = name.split('x').map(Number) as [number, number];
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(350);
        const fit = await page.evaluate(() => {
          const card = document.querySelector('.page-results') as HTMLElement;
          const doc = document.documentElement;
          const r = card.getBoundingClientRect();
          return {
            card: card.scrollHeight <= card.clientHeight + 1,
            page: doc.scrollHeight <= doc.clientHeight && doc.scrollWidth <= doc.clientWidth,
            inside: r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1,
            cards: card.querySelectorAll('.result-card').length,
            timeline: card.querySelector('.result-timeline') !== null,
            map: (card.querySelector('.result-route') as HTMLCanvasElement).getBoundingClientRect().width,
          };
        });
        assert.ok(fit.card && fit.page && fit.inside, `${name}: the results fit (${JSON.stringify(fit)})`);
        assert.equal(fit.cards, 5, `${name}: five stat cards`);
        assert.ok(fit.timeline, `${name}: the haul timeline`);
        assert.ok(fit.map >= 96, `${name}: a readable route map (${fit.map}px)`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('says when logs were still on the beaver’s back', async () => {
    const { page, errors, close } = await practiceResults('hoard', 16_000, null);
    try {
      assert.match((await page.textContent('.result-note')) ?? '', /\d+ logs? (was|were) still on your back when the round ended/);
      assert.match((await page.textContent('.result-cards')) ?? '', /Collected\s*\d+\s*of \d+/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
});
