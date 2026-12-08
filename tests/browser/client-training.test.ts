/**
 * Posts with no playable daily (A20/A21 fix from the real playtest): an M0
 * probe post shows the training river on the feed card, plays it as
 * practice entirely on the device, never offers ranked play, and gives
 * moderators (only) the way into their tools. Runs the preview harness
 * (real server routes) on a free port, stopped by its PID.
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

type Opened = { context: BrowserContext; page: Page; errors: string[]; requests: string[] };

const open = async (path: string, user: string, size: { width: number; height: number }): Promise<Opened> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: user, url: base }]);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: null, helpSeen: true }));
    } catch {
      // Without storage the help screen shows first; these tests don't need it.
    }
  });
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  return { context, page, errors, requests };
};

const noRankedWording = async (page: Page, root: string): Promise<void> => {
  assert.equal(await page.locator(`${root} .mode-badge[data-mode="ranked"]`).count(), 0, 'no ranked chip');
  const text = (await page.textContent(root)) ?? '';
  assert.doesNotMatch(text.replace(/never ranked/gi, ''), /\branked\b/i, `no ranked wording in ${root}`);
};

describe('posts without a daily in the browser', { skip }, () => {
  before(async () => {
    await startHarness();
    const response = await fetch(`${base}/__ctl?post=probe&dayIndex=0`);
    assert.equal(response.status, 200);
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  for (const size of [{ width: 288, height: 480 }, { width: 700, height: 520 }]) {
    it(`shows the training river on the feed card at ${size.width} px`, async () => {
      const { context, page, errors } = await open('/splash.html?nav=0', 'none', size);
      try {
        await page.waitForFunction(() => document.querySelector('.card-title')?.textContent === 'Today’s river isn’t out yet');
        assert.match((await page.textContent('.preview-tag')) ?? '', /Training river/);
        const canvas = await page.evaluate(() => {
          const c = document.querySelector('canvas.map-preview') as HTMLCanvasElement;
          return { width: c.getBoundingClientRect().width, hidden: c.closest('[hidden]') !== null };
        });
        assert.ok(canvas.width >= 120 && !canvas.hidden, `the preview is drawn (${canvas.width}px)`);
        assert.match((await page.textContent('.play')) ?? '', /Practice on the training river/);
        assert.equal(await page.isVisible('.ranks'), false, 'no leaderboard for a post without a daily');
        await noRankedWording(page, '.card');
        const scroll = await page.evaluate(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight);
        assert.ok(scroll, 'the card fits without scrolling');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }

  it('goes from the card straight into a training practice that never reaches the ranked routes', async () => {
    const { context, page, errors, requests } = await open('/splash.html', 'none', { width: 390, height: 844 });
    try {
      await page.waitForFunction(() => /training river/.test(document.querySelector('.play')?.textContent ?? ''));
      await page.click('.play');
      await page.waitForURL(/game\.html/);
      await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Countdown', null, { timeout: 15_000 });
      assert.match((await page.textContent('.countdown-note')) ?? '', /Practice: the training river/);
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'practice');
      await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Playing', null, { timeout: 8_000 });
      await page.keyboard.down('ArrowUp');
      await page.waitForTimeout(800);
      await page.keyboard.up('ArrowUp');
      await page.click('.end-btn');
      await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'ResultsLocal');
      assert.equal(await page.getAttribute('.result-status', 'data-tone'), 'practice');
      assert.match((await page.textContent('.results-day')) ?? '', /Training River \(practice only\)/);
      assert.ok(!requests.some((path) => path.startsWith('/api/runs/')), 'no run start or submission');
      assert.equal(await page.evaluate(() => localStorage.getItem('bb:pending')), null);
      // Back leads to a launch screen that still offers the training river, never a dead end.
      await page.click('.results-actions .btn:has-text("Back")');
      await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
      assert.match((await page.textContent('#launch-title')) ?? '', /Today’s river isn’t out yet/);
      assert.ok(await page.isVisible('.launch-play:has-text("training river")'));
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('offers practice instead of a dead end, and moderator tools only to moderators', async () => {
    const guest = await open('/game.html?touch=0', 'none', { width: 390, height: 844 });
    try {
      await guest.page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'RecoverableError');
      assert.match((await guest.page.textContent('.page-error h1')) ?? '', /Today’s river isn’t out yet/);
      assert.match((await guest.page.textContent('.page-error .btn-primary')) ?? '', /Practice on the training river/);
      assert.equal(await guest.page.locator('.page-error button:has-text("Try again")').count(), 0, 'no dead-end retry');
      assert.equal(await guest.page.locator('[data-testid="mod-entry"]').count(), 0, 'players never see moderator tools');
      await noRankedWording(guest.page, '.page-error');
      assert.deepEqual(guest.errors, []);
    } finally {
      await guest.context.close();
    }
    const mod = await open('/game.html?touch=0', 'mod', { width: 844, height: 390 });
    try {
      await mod.page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'RecoverableError');
      const entry = mod.page.locator('.page-error [data-testid="mod-entry"]');
      assert.equal(await entry.count(), 1);
      await entry.click();
      await mod.page.waitForSelector('dialog[open]', { timeout: 10_000 });
      assert.deepEqual(mod.errors.filter((e) => !/Failed to load resource/.test(e)), []);
    } finally {
      await mod.context.close();
    }
  });
});
