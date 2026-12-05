/**
 * Results, rankings, archive and privacy in the real page (A60 client),
 * run by `npm run test:browser`. The preview harness runs the real server
 * routes (A30 start, A31 submit and leaderboard, A60 archive and deletion)
 * on fake platform storage, on a free port, and is stopped by its PID.
 *
 *  - A ranked round goes start -> submit -> verified with rank; its first
 *    submit response is lost and the retry gets the same receipt (R09).
 *  - A ranked round whose submission keeps failing never shows verified
 *    (R12), survives a reload on this device and is recovered.
 *  - Rankings show shared ranks, pagination, the caller's row and the
 *    previous day; the archive explains unplayable days (D08) and practices
 *    a past day's own map (D06); deletion removes the player (privacy).
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { LeaderboardResponse, RunStatusResponse } from '../../src/shared/contracts/api.ts';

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

const control = async (query: string): Promise<void> => {
  const response = await fetch(`${base}/__ctl?${query}`);
  assert.equal(response.status, 200);
};

const apiAs = async <T>(user: string, path: string): Promise<T> => {
  const response = await fetch(`${base}${path}`, { headers: { cookie: `u=${user}` } });
  return (await response.json()) as T;
};

type Opened = { page: Page; errors: string[]; close(): Promise<void> };

/** Opens game.html for `user` with help already seen; expected 5xx/404 resource logs are not errors. */
const openGame = async (user: string, query = 'touch=0', size = { width: 390, height: 844 }): Promise<Opened> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: user, url: base }]);
  await context.addInitScript(() => {
    try {
      if (!localStorage.getItem('bb:settings')) {
        localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: null, helpSeen: true }));
      }
    } catch {
      // The help screen appears instead; tests click past it.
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

const screenIs = (page: Page, names: string[], timeout = 10_000): Promise<unknown> =>
  page.waitForFunction((want) => want.includes(document.getElementById('app')?.dataset.screen ?? ''), names, { timeout });

const noPageScroll = async (page: Page, label: string): Promise<void> => {
  const m = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(m.sh <= m.ch && m.sw <= m.cw, `${label}: the page scrolls (${JSON.stringify(m)})`);
};

describe('results, rankings and privacy in the browser', { skip, concurrency: true }, () => {
  before(async () => {
    await startHarness();
    await control('players=30&archive=1');
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('verifies a ranked round with rank, and a lost submit response gets the same receipt', async () => {
    const user = 'verifier';
    await control(`dropSubmitFor=${user}`);
    const { page, errors, close } = await openGame(user, 'touch=0&autopilot=1&ranked=solo');
    const submits: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/runs/submit')) submits.push(request.postData() ?? '');
    });
    try {
      await page.click('.launch-play');
      await screenIs(page, ['ResultsVerified', 'ResultsUnranked'], 120_000);
      assert.equal(await page.evaluate(() => document.getElementById('app')?.dataset.screen), 'ResultsVerified');
      assert.equal(await page.getAttribute('.result-status', 'data-tone'), 'verified');
      const shown = Number(await page.textContent('.result-number'));
      const last = await page.evaluate(() => (globalThis as unknown as { __bbLastRun: { summary: { score: number } } }).__bbLastRun.summary.score);
      assert.equal(shown, last, 'the verified number is the server replay of the same transcript');
      await page.waitForFunction(() => /\d+ of \d+/.test(document.querySelector('.result-standing')?.textContent ?? ''), null, { timeout: 10_000 });
      assert.match((await page.textContent('.result-standing')) ?? '', /Rank\s*\d+ of \d+/);
      assert.doesNotMatch((await page.textContent('.page-results')) ?? '', /%|percent/i, 'never a percentile');

      // The first answer was lost; the retry sent the identical bytes and got the server's one receipt.
      assert.ok(submits.length >= 2, `the lost response was retried (${submits.length} submits)`);
      assert.ok(submits.every((body) => body === submits[0]), 'every retry is byte-identical');
      const runId = (JSON.parse(submits[0] ?? '{}') as { runId?: string }).runId ?? '';
      const status = await apiAs<RunStatusResponse>(user, `/api/runs/${runId}`);
      assert.equal(status.state, 'ACCEPTED');
      assert.equal(status.receipt?.score, shown, 'the page shows the stored receipt');
      const board = await apiAs<LeaderboardResponse>(user, '/api/leaderboard');
      assert.equal(board.me?.score, shown);
      assert.equal(await page.evaluate(() => localStorage.getItem('bb:pending')), null, 'nothing left pending on the device');
      await page.click('.results-actions .btn:has-text("Copy")');
      await page.waitForFunction(() => (document.querySelector('.share-status')?.textContent ?? '').length > 0);
      await noPageScroll(page, 'verified results');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('never shows verified while saving fails, keeps the run through a reload and recovers it (R12)', async () => {
    const user = 'reloader';
    await control(`failSubmitFor=${user}`);
    const { page, errors, close } = await openGame(user, 'touch=0&autopilot=1&ranked=solo', { width: 844, height: 390 });
    try {
      await page.click('.launch-play');
      await screenIs(page, ['SubmissionRetry'], 120_000);
      assert.equal(await page.getAttribute('.result-status', 'data-tone'), 'retry');
      assert.match((await page.textContent('.result-status')) ?? '', /Not confirmed yet/);
      assert.doesNotMatch((await page.textContent('.page-results')) ?? '', /Verified/);
      const pending = await page.evaluate(() => localStorage.getItem('bb:pending'));
      assert.ok(pending && pending.includes('"runId"'), 'the transcript is saved on this device');
      await noPageScroll(page, 'retry results');

      await control('failSubmitFor=none');
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(() => document.querySelector('.launch-notice')?.getAttribute('data-tone') === 'verified', null, { timeout: 30_000 });
      assert.match((await page.textContent('.launch-notice')) ?? '', /verified: \d+ logs? banked/);
      assert.equal(await page.evaluate(() => localStorage.getItem('bb:pending')), null);
      const board = await apiAs<LeaderboardResponse>(user, '/api/leaderboard');
      assert.ok(board.me && board.me.score >= 0, 'the recovered run is ranked once');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('shows shared ranks, pagination, the caller’s row and the previous day', async () => {
    const { page, errors, close } = await openGame('watcher', 'touch=0', { width: 1280, height: 800 });
    try {
      await page.click('.launch-more .btn:has-text("Ranks")');
      await page.waitForSelector('.board-row');
      const ranks = await page.$$eval('.board-row .board-rank b', (els) => els.map((e) => Number(e.textContent)));
      assert.deepEqual(ranks.slice(0, 4), [1, 1, 3, 3], 'tied players share a rank and the next rank skips');
      assert.ok(ranks.every((r, i) => i === 0 || r >= (ranks[i - 1] ?? 0)));
      assert.ok((await page.locator('.board-row[data-tied="true"]').count()) >= 4);
      const rowsText = (await page.textContent('.board-rows')) ?? '';
      assert.match(rowsText, /[A-Z][a-z]+ [A-Z][a-z]+/, 'a missing account shows a friendly stand-in name (D-045)');
      assert.doesNotMatch(rowsText, /t2_/, 'never a raw ID');
      assert.match((await page.textContent('.board-me')) ?? '', /Not ranked yet today/);
      assert.match((await page.textContent('.board-page')) ?? '', /Page 1 of \d+/);
      await page.click('.board-pager .btn:has-text("Next")');
      await page.waitForFunction(() => /Page 2 of/.test(document.querySelector('.board-page')?.textContent ?? ''));
      // Other tests in this file submit runs and delete a seeded player concurrently, so
      // page 2 is checked against the participant count of the same response, not a fixed number.
      const participants = Number(/(\d+) players?/.exec((await page.textContent('.board-count')) ?? '')?.[1] ?? NaN);
      assert.ok(participants > 25, `enough players for a second page (${participants})`);
      assert.equal(await page.locator('.board-row').count(), Math.min(25, participants - 25), 'page 2 holds the players after the first 25');
      assert.match((await page.textContent('.board-fresh')) ?? '', /Updated/);
      await page.click('.board-days .btn:has-text("Yesterday")');
      await page.waitForFunction(() => document.querySelectorAll('.board-row').length === 3);
      const yesterday = await page.$$eval('.board-row .board-rank b', (els) => els.map((e) => Number(e.textContent)));
      assert.deepEqual(yesterday, [1, 2, 2]);
      assert.match((await page.textContent('.board-state')) ?? '', /Final/);
      await noPageScroll(page, 'leaderboard');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('explains unplayable archive days and practices a past day’s own map (D06, D08)', async () => {
    const { page, errors, close } = await openGame('historian', 'touch=0', { width: 390, height: 844 });
    try {
      await page.click('.launch-more .btn:has-text("Ranks")');
      await page.click('#tab-archive');
      await page.waitForSelector('.archive-entry');
      const entries = page.locator('.archive-entry');
      assert.ok((await entries.count()) >= 4);
      const voided = page.locator('.archive-entry[data-state="VOID"]');
      assert.match((await voided.textContent()) ?? '', /voided/i);
      assert.equal(await voided.locator('button:has-text("Practice")').count(), 0);
      const unsupported = page.locator('.archive-entry[data-playable="false"]', { hasText: 'can no longer run' });
      assert.equal(await unsupported.count(), 1, 'an unsupported-rules day says so honestly');
      const yesterday = page.locator('.archive-entry[data-today="false"][data-playable="true"]').first();
      await yesterday.locator('button:has-text("Practice")').click();
      await screenIs(page, ['Countdown'], 15_000);
      assert.match((await page.textContent('.countdown-note')) ?? '', /Practice: The Shortcut \(Daily #\d+\)/);
      assert.equal(await page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'practice');
      await screenIs(page, ['Playing'], 8_000);
      await page.click('.end-btn');
      await screenIs(page, ['ResultsLocal']);
      assert.equal(await page.getAttribute('.result-status', 'data-tone'), 'practice');
      await noPageScroll(page, 'practice results');
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('deletes a player’s data after explicit confirmation', async () => {
    const before = await apiAs<LeaderboardResponse>('seed05', '/api/leaderboard');
    assert.ok(before.me, 'the seeded player is ranked before deletion');
    const { page, errors, close } = await openGame('seed05', 'touch=0', { width: 390, height: 844 });
    try {
      await page.click('.topbar-tools [aria-haspopup="dialog"]');
      await page.click('dialog.settings button:has-text("Privacy")');
      await page.waitForSelector('dialog.privacy[open]');
      assert.match((await page.textContent('dialog.privacy')) ?? '', /30 days after the day closes/);
      assert.match((await page.textContent('dialog.privacy')) ?? '', /Moderator exclusions/);
      await page.click('dialog.privacy button:has-text("Delete my data…")');
      assert.equal(await page.isDisabled('dialog.privacy .btn-danger'), true, 'needs the typed confirmation');
      await page.fill('dialog.privacy .privacy-confirm', 'DELETE');
      await page.click('dialog.privacy .btn-danger');
      await page.waitForFunction(() => document.querySelector('.privacy-status')?.getAttribute('data-tone') === 'done', null, { timeout: 15_000 });
      const afterDelete = await apiAs<LeaderboardResponse>('seed05', '/api/leaderboard');
      assert.equal(afterDelete.me, null, 'no longer ranked');
      assert.equal(afterDelete.participants, before.participants - 1);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });

  it('settles a stored run status for the caller only', async () => {
    const status = await fetch(`${base}/api/runs/run00000000000000000001`, { headers: { cookie: 'u=stranger' } });
    const body = (await status.json()) as RunStatusResponse | { code: string };
    assert.equal('code' in body ? body.code : null, 'RUN_NOT_FOUND', 'another player’s run reveals nothing');
  });
});
