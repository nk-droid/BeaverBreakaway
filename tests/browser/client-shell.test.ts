/**
 * Browser tests for the client shell (A20), run by `npm run test:browser`
 * (which builds first). They start the preview harness in --mock-api mode
 * on a free port, drive system Chrome with playwright-core, and stop the
 * harness by its PID. No Reddit calls of any kind.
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

const SIZES = {
  inline: { width: 288, height: 480 },
  portrait: { width: 390, height: 844 },
  landscape: { width: 844, height: 390 },
  desktop: { width: 1280, height: 800 },
} as const;

let harness: ChildProcess | null = null;
let base = '';
let browser: Browser | null = null;

const startHarness = async (): Promise<void> => {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', 'scripts/preview-challenge.ts', '--mock-api'],
    { cwd: ROOT, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }
  );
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

type Session = { context: BrowserContext; page: Page; errors: string[]; requests: string[] };

const open = async (path: string, size: { width: number; height: number }, user = 'ann'): Promise<Session> => {
  if (!browser) throw new Error('no browser');
  const touch = path.includes('touch=1');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch });
  await context.addCookies([{ name: 'u', value: user, url: base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  return { context, page, errors, requests };
};

/** The page itself never scrolls (internal panels may, the document may not). */
const assertNoPageScroll = async (page: Page, label: string): Promise<void> => {
  const metrics = await page.evaluate(() => {
    window.scrollTo(0, 400);
    const el = document.documentElement;
    return { sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth, y: window.scrollY, x: window.scrollX };
  });
  assert.ok(metrics.sh <= metrics.ch, `${label}: page scrolls vertically (${metrics.sh} > ${metrics.ch})`);
  assert.ok(metrics.sw <= metrics.cw, `${label}: page scrolls horizontally (${metrics.sw} > ${metrics.cw})`);
  assert.equal(metrics.y, 0, `${label}: window scrolled`);
};

/** Every visible button is at least 44 x 44 CSS px. */
const assertTapTargets = async (page: Page, label: string): Promise<void> => {
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('button')]
      .filter((b) => b.checkVisibility())
      .map((b) => ({ text: b.textContent?.trim() ?? '', ...b.getBoundingClientRect().toJSON() }) as { text: string; width: number; height: number })
      .filter((b) => b.width < 44 || b.height < 44)
  );
  assert.deepEqual(small, [], `${label}: buttons below 44 px`);
};

const screen = (page: Page): Promise<string | null> => page.evaluate(() => document.getElementById('app')?.dataset.screen ?? null);

type Frame = { sample: number; direction: number; build: boolean };
type RuntimeView = { driver: { frames: Frame[] } };
/** Waits until the live round's newest input sample satisfies `want` (direction, or a build count). */
const waitForSample = async (page: Page, want: { direction?: number; buildsAtLeast?: number }): Promise<void> => {
  await page.waitForFunction(
    (w) => {
      const frames = (globalThis as unknown as { __bbRuntime?: RuntimeView }).__bbRuntime?.driver.frames ?? [];
      const last = frames[frames.length - 1];
      if (!last) return false;
      if (w.direction !== undefined && last.direction !== w.direction) return false;
      if (w.buildsAtLeast !== undefined && frames.filter((f) => f.build).length < w.buildsAtLeast) return false;
      return true;
    },
    want,
    { timeout: 5_000 }
  );
};
const sampleCount = (page: Page): Promise<number> =>
  page.evaluate(() => (globalThis as unknown as { __bbRuntime?: RuntimeView }).__bbRuntime?.driver.frames.length ?? 0);

const waitForScreen = async (page: Page, name: string, timeout = 8_000): Promise<void> => {
  await page.waitForFunction((want) => document.getElementById('app')?.dataset.screen === want, name, { timeout });
};

/** Dismisses first-time help and lands on Launch. */
const toLaunch = async (page: Page): Promise<void> => {
  await waitForScreen(page, 'Help');
  await page.click('.help-done');
  await waitForScreen(page, 'Launch');
};

describe('client shell in the browser', { skip }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('shows a legible launch card at 288 px without Phaser and opens the game from the click', async () => {
    await control('fail=0&unavailable=0&state=auto');
    const { context, page, errors, requests } = await open('/splash.html?nav=0', SIZES.inline);
    try {
      await page.waitForFunction(() => document.querySelector('.card-title')?.textContent === 'The Shortcut');
      await assertNoPageScroll(page, 'inline');
      await assertTapTargets(page, 'inline');
      const text = await page.textContent('.card');
      assert.match(text ?? '', /Daily #1/);
      assert.match(text ?? '', /three-log bridge/);
      assert.match(text ?? '', /Ranked/);
      assert.match(text ?? '', /New river in \d+h \d{2}m|New river in \d+m/);
      // The status reads as icon chips, and the twist stays on one line (its whole sentence is still in the text).
      assert.ok((await page.locator('.status .chip').count()) >= 1, 'the status shows as chips');
      const twist = await page.evaluate(() => {
        const el = document.querySelector('.twist')!;
        return { height: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) };
      });
      assert.ok(twist.height <= twist.line * 1.5, `a one-line twist (${twist.height}px for ${twist.line}px lines)`);
      const canvas = await page.evaluate(() => {
        const c = document.querySelector('canvas.map-preview') as HTMLCanvasElement;
        return { w: c.width, css: c.getBoundingClientRect().width, label: c.getAttribute('aria-label') };
      });
      assert.ok(canvas.css >= 96, `map preview too small: ${canvas.css}`);
      assert.match(canvas.label ?? '', /27 logs/);
      const fontSizes = await page.evaluate(() =>
        [...document.querySelectorAll('.card p, .card span, .card h1')].map((el) => parseFloat(getComputedStyle(el).fontSize))
      );
      assert.ok(Math.min(...fontSizes) >= 12, 'no text smaller than 12 px on the card');
      assert.ok(!requests.some((path) => path.includes('phaser')), 'the feed card must not load Phaser');
      await page.click('.play');
      // Effects are posted to the (absent) parent frame and arrive as a later message.
      await page.waitForFunction(() =>
        (globalThis as unknown as { __fx: { immersiveMode?: { entryUrl?: string } }[] }).__fx.some((fx) =>
          fx.immersiveMode?.entryUrl?.endsWith('/game.html')
        )
      );
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('offers logged-out visitors a guest race and a sign-in prompt on demand (D-046)', async () => {
    const { context, page, errors } = await open('/splash.html?nav=0', SIZES.inline, 'none');
    try {
      await page.waitForFunction(() => document.querySelector('.card:not([data-loading]) .status .mode-badge')?.getAttribute('data-mode') === 'guest');
      assert.match((await page.textContent('.play')) ?? '', /Play/);
      const fxBefore = await page.evaluate(() => (globalThis as unknown as { __fx: unknown[] }).__fx.length);
      assert.equal(fxBefore, 0, 'no prompt before the player asks');
      await page.click('.sign-in');
      await page.waitForFunction(() => (globalThis as unknown as { __fx: { loginPrompt?: unknown }[] }).__fx.some((fx) => fx.loginPrompt));
      const prompts = await page.evaluate(() => (globalThis as unknown as { __fx: { loginPrompt?: unknown }[] }).__fx.filter((fx) => fx.loginPrompt).length);
      assert.equal(prompts, 1);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  for (const [name, size] of Object.entries({ portrait: SIZES.portrait, landscape: SIZES.landscape, desktop: SIZES.desktop })) {
    it(`boots the expanded shell at ${name} size with help, no scrolling and no console errors`, async () => {
      await control('fail=0&unavailable=0&state=auto');
      const { context, page, errors } = await open('/game.html', size);
      try {
        await waitForScreen(page, 'Help');
        assert.equal(await page.locator('.help-step').count(), 3);
        await assertNoPageScroll(page, `${name} help`);
        await assertTapTargets(page, `${name} help`);
        // Pictures with a few words each; the full rules are one tap away and come back to the steps.
        const captions = await page.$$eval('.help-step p', (els) => els.map((el) => el.textContent ?? ''));
        for (const caption of captions) assert.ok(caption.trim().split(/\s+/).length <= 6, `${name}: a short caption (${caption})`);
        await page.click('.help-rules-toggle');
        assert.equal(await page.isVisible('.help-rules'), true, `${name}: rules shown`);
        assert.equal(await page.isVisible('.help-steps'), false, `${name}: steps hidden behind the rules`);
        assert.ok((await page.locator('.help-rules li').count()) >= 6, `${name}: every rule listed`);
        assert.equal(await page.getAttribute('.help-rules-toggle', 'aria-expanded'), 'true');
        await page.click('.help-rules-toggle');
        assert.equal(await page.isVisible('.help-steps'), true, `${name}: back to the steps`);
        await page.click('.help-done');
        await waitForScreen(page, 'Launch');
        await assertNoPageScroll(page, `${name} launch`);
        await assertTapTargets(page, `${name} launch`);
        assert.equal(await page.getAttribute('.page-launch .mode-badge', 'data-mode'), 'ranked');
        await page.reload({ waitUntil: 'networkidle' });
        await waitForScreen(page, 'Launch');
        assert.equal(await screen(page), 'Launch', 'help is remembered and not shown again');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }

  it('plays a practice round with the keyboard and ends it into a practice result', async () => {
    const { context, page, errors } = await open('/game.html?touch=0', SIZES.desktop, 'none');
    try {
      await toLaunch(page);
      // Logged out: the main button races live as a guest (D-046); practice is the tile beside Rules.
      assert.match((await page.textContent('.launch-play')) ?? '', /Race live/);
      assert.equal(await page.getAttribute('.page-launch .status .mode-badge', 'data-mode'), 'guest');
      await page.click('.launch-more .launch-tile:has-text("Practice")');
      await waitForScreen(page, 'Countdown');
      assert.match((await page.textContent('.countdown-note')) ?? '', /Practice/);
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'practice');
      await waitForScreen(page, 'Playing');
      await assertNoPageScroll(page, 'desktop play');
      await page.keyboard.down('ArrowRight');
      await waitForSample(page, { direction: 0 });
      await page.keyboard.down('ArrowDown');
      await waitForSample(page, { direction: 32 });
      await page.keyboard.up('ArrowRight');
      await page.keyboard.up('ArrowDown');
      await waitForSample(page, { direction: 256 });
      await page.keyboard.press('Space');
      await waitForSample(page, { buildsAtLeast: 1 });
      await page.keyboard.press('KeyE');
      await waitForSample(page, { buildsAtLeast: 2 });
      await page.click('.end-btn');
      await waitForScreen(page, 'ResultsLocal');
      assert.equal(await page.getAttribute('.result-status', 'data-tone'), 'practice');
      assert.match((await page.textContent('.result-status')) ?? '', /never ranked/);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('starts a ranked round, steers with the touch stick and survives rotation without resetting', async () => {
    const { context, page, errors } = await open('/game.html?touch=1&ranked=solo', SIZES.portrait);
    try {
      await toLaunch(page);
      await page.click('.launch-play');
      await waitForScreen(page, 'Countdown');
      assert.match((await page.textContent('.countdown-note')) ?? '', /Ranked/);
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'ranked');
      await waitForScreen(page, 'Playing');
      await assertNoPageScroll(page, 'portrait play');
      await assertTapTargets(page, 'portrait play');
      const layout = await page.evaluate(() => {
        const rect = (sel: string): DOMRect => (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
        return { field: rect('.play-field').toJSON(), stick: rect('.stick-zone').toJSON(), build: document.querySelector('.build-btn')?.getBoundingClientRect().toJSON() ?? null };
      }) as { field: DOMRect; stick: DOMRect; build: DOMRect };
      // D-039: a phone field zooms and follows the beaver, filling the free height.
      assert.equal(await page.getAttribute('.play', 'data-zoomed'), 'true');
      assert.equal(Math.round(layout.field.height), SIZES.portrait.height, 'portrait map fills screen');
      assert.ok(layout.stick.top < layout.field.bottom && layout.stick.top > layout.field.top, 'stick overlays map');
      assert.equal(layout.build, null);
      assert.ok(Math.abs(layout.stick.x + layout.stick.width / 2 - SIZES.portrait.width / 2) <= 1);

      const cx = layout.stick.left + layout.stick.width / 2;
      const cy = layout.stick.top + layout.stick.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx, cy + 60, { steps: 4 });
      await waitForSample(page, { direction: 64 });
      await page.mouse.move(cx - 60, cy, { steps: 4 });
      await waitForSample(page, { direction: 128 });
      await page.mouse.up();
      await waitForSample(page, { direction: 256 });

      const before = await sampleCount(page);
      await page.setViewportSize(SIZES.landscape);
      await page.waitForTimeout(400);
      assert.equal(await screen(page), 'Playing', 'rotation keeps the round');
      const afterRotate = await sampleCount(page);
      assert.ok(afterRotate > before, `samples continue (${before} -> ${afterRotate})`);
      const rotated = await page.evaluate(() => {
        const rect = (sel: string): DOMRect => (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
        return { field: rect('.play-field').toJSON(), stick: rect('.stick-zone').toJSON(), build: document.querySelector('.build-btn')?.getBoundingClientRect().toJSON() ?? null };
      }) as { field: DOMRect; stick: DOMRect; build: DOMRect };
      assert.equal(Math.round(rotated.field.width), SIZES.landscape.width, 'landscape map fills screen');
      assert.ok(rotated.stick.right > rotated.field.left && rotated.stick.right < rotated.field.right, 'stick overlays map');
      assert.equal(rotated.build, null);
      await assertNoPageScroll(page, 'landscape play');
      await page.mouse.dblclick(rotated.stick.left + rotated.stick.width / 2, rotated.stick.top + rotated.stick.height / 2, { delay: 80 });
      await waitForSample(page, { buildsAtLeast: 1 });
      assert.equal(await page.locator('.end-btn').count(), 0, 'ranked rounds cannot be ended early');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('shows distinct recoverable states for a failed bootstrap and an unavailable challenge', async () => {
    await control('fail=1');
    const failed = await open('/game.html', SIZES.portrait);
    try {
      await waitForScreen(failed.page, 'RecoverableError', 15_000);
      assert.equal(await failed.page.getAttribute('.page-error', 'data-kind'), 'bootstrap');
      await assertTapTargets(failed.page, 'error');
      await control('fail=0');
      await failed.page.click('.page-error .btn-primary');
      await waitForScreen(failed.page, 'Help');
      assert.ok(failed.errors.every((e) => /Failed to load resource/.test(e)), failed.errors.join('\n'));
    } finally {
      await failed.context.close();
    }
    await control('unavailable=1');
    const missing = await open('/game.html', SIZES.portrait);
    try {
      await waitForScreen(missing.page, 'RecoverableError');
      assert.equal(await missing.page.getAttribute('.page-error', 'data-kind'), 'unavailable');
      assert.match((await missing.page.textContent('.page-error')) ?? '', /could not be loaded/);
      assert.deepEqual(missing.errors, []);
    } finally {
      await missing.context.close();
      await control('unavailable=0');
    }
  });

  it('offers another day as practice when this post’s challenge is unavailable', async () => {
    await control('unavailable=1&archive=1');
    const { context, page, errors } = await open('/game.html?touch=0', SIZES.desktop);
    try {
      await waitForScreen(page, 'RecoverableError');
      assert.equal(await page.getAttribute('.page-error', 'data-kind'), 'unavailable');
      const offer = page.locator('.page-error .btn-primary');
      assert.match((await offer.textContent()) ?? '', /Practice\s*The Shortcut/);
      await offer.click();
      await waitForScreen(page, 'Countdown', 15_000);
      assert.match((await page.textContent('.countdown-note')) ?? '', /Practice: The Shortcut \(Daily #\d+\)/);
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'practice');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await control('unavailable=0');
    }
  });

  it('stores sound, reduced-motion and performance settings', async () => {
    const { context, page, errors } = await open('/game.html', SIZES.portrait);
    try {
      await toLaunch(page);
      const toggle = page.locator('.topbar-tools .sound-toggle');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      await page.click('.topbar [aria-haspopup="dialog"]');
      await page.check('input[name="bb-motion"][value="reduce"]');
      await page.getByRole('checkbox', { name: 'Performance mode: lighter effects and 30 FPS from the next race' }).check();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), 'reduce');
      await page.click('dialog.settings .btn-primary');
      await page.reload({ waitUntil: 'networkidle' });
      await waitForScreen(page, 'Launch');
      assert.equal(await page.getAttribute('.topbar-tools .sound-toggle', 'aria-pressed'), 'false');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), 'reduce');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.performance), 'on');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
