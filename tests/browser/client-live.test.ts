/**
 * Live daily races in the real page (D-037), run by `npm run test:browser`.
 * The preview harness runs the real app with its /api/live routes on a free
 * port (stopped by PID); realtime reaches the pages through the harness hub
 * and an injected shim, so `connectRealtime` runs unchanged. Each test moves
 * the server clock to just before a round (`/__ctl?liveNext=`) before opening
 * pages, which then sync their clocks on load.
 *
 *  - Leaving the lobby before joining closes takes you off the roster.
 *  - Two players (ann and bob, on the deterministic `livepilot=chase`) join
 *    the same round, see each other move, bump so logs scatter, and get the
 *    same server result, which equals both devices' rollback predictions.
 *  - On phones (320, 360, 390 px wide) the standings chips, HUD stats,
 *    mini-map and toasts never overlap.
 *  - With realtime refused the match runs on polling (ann on `livepilot=patrol`); the keyboard steers;
 *    a dropped connection shows "Reconnecting…"; reopening mid-match resumes.
 *  - A logged-out visitor (`u=none`, with the harness's per-browser loid) races as a guest under a
 *    stand-in name: Guest badges, named in everyone's chips (never a shape), scored, never ranked.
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

const control = async (query: string): Promise<Record<string, unknown>> => (await fetch(`${base}/__ctl?${query}`)).json() as Promise<Record<string, unknown>>;

type Player = { context: BrowserContext; page: Page; errors: string[] };

const open = async (user: string, query: string, size = { width: 390, height: 844 }, context?: BrowserContext, touch = false): Promise<Player> => {
  if (!browser) throw new Error('no browser');
  const ctx = context ?? (await browser.newContext({ viewport: size, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch }));
  if (!context) {
    await ctx.addCookies([{ name: 'u', value: user, url: base }]);
    await ctx.addInitScript(() => {
      try {
        if (!localStorage.getItem('bb:settings')) localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: true, helpSeen: true }));
      } catch {
        // Defaults apply.
      }
    });
  }
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  // A page that resumes a match polls at once, so the network never goes idle there.
  await page.goto(`${base}/game.html?touch=0&${query}`, { waitUntil: context ? 'domcontentloaded' : 'networkidle' });
  return { context: ctx, page, errors };
};

const screen = (page: Page): Promise<string> => page.evaluate(() => document.getElementById('app')?.dataset.screen ?? '');
const waitScreen = (page: Page, name: string, timeout = 20_000): Promise<unknown> =>
  page.waitForFunction((want) => document.getElementById('app')?.dataset.screen === want, name, { timeout });

type Beaver = { slot: number; x: number; y: number; carried: number; score: number; bumps: number; logsLost: number };
type LiveDebug = { tick: number; mySlot: number; players: number; beavers: Beaver[]; net: { status: string; realtime: boolean; polls: number; messages: number } | null; hash: string; rollbacks: number };
const live = (page: Page): Promise<LiveDebug> => page.evaluate(() => (globalThis as unknown as { __bbLive: { debugState(): LiveDebug } }).__bbLive.debugState());

const otherOf = (d: LiveDebug): Beaver => d.beavers.find((b) => b.slot !== d.mySlot)!;

/** How far (world units, along x) the other beaver ranges over `ms`, as this page sees it. */
const otherSpread = async (page: Page, ms: number): Promise<number> => {
  const xs: number[] = [];
  for (let t = 0; t < ms; t += 150) {
    xs.push(otherOf(await live(page)).x);
    await page.waitForTimeout(150);
  }
  return Math.max(...xs) - Math.min(...xs);
};

describe('live daily races in the browser', { skip, concurrency: false }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('shows the lobby as the ranked daily and leaving takes you off the roster', async () => {
    await control('liveNext=25000');
    const ann = await open('lobbyann', '');
    const bob = await open('lobbybob', '');
    try {
      assert.match((await ann.page.textContent('.launch-play')) ?? '', /Race live/);
      await ann.page.click('.launch-play');
      await bob.page.click('.launch-play');
      await waitScreen(ann.page, 'Lobby');
      await ann.page.waitForFunction(() => document.querySelectorAll('.lobby-beaver').length === 2, null, { timeout: 10_000 });
      assert.match((await ann.page.textContent('.lobby-card')) ?? '', /ranked daily/);
      assert.match((await ann.page.textContent('.lobby-countdown')) ?? '', /^0:\d\d$/);
      assert.equal(await ann.page.textContent('.lobby-beaver[data-me="true"] .lobby-name'), 'lobbyann');
      // Eight seats: the two beavers who joined, then empty stumps; the count is read out as a sentence.
      assert.equal(await ann.page.locator('.lobby-roster > li').count(), 8, 'a seat for every beaver a race can hold');
      assert.match((await ann.page.textContent('.lobby-count')) ?? '', /2 of 8 beavers ready/);
      assert.equal(await ann.page.textContent('.lobby-seats-count'), '2/8');
      await bob.page.click('.lobby-leave');
      await waitScreen(bob.page, 'Launch');
      await ann.page.waitForFunction(() => document.querySelectorAll('.lobby-beaver').length === 1, null, { timeout: 10_000 });
      await ann.page.click('.lobby-leave');
      await waitScreen(ann.page, 'Launch');
      assert.deepEqual([...ann.errors, ...bob.errors], []);
    } finally {
      await ann.context.close();
      await bob.context.close();
    }
  });

  it('races two players in one round: they see each other, a bump scatters logs, and both get the same server result', async () => {
    await control('liveNext=16000');
    const ann = await open('ann', 'livepilot=chase', { width: 1280, height: 800 });
    const bob = await open('bob', 'livepilot=chase', { width: 390, height: 844 });
    try {
      for (const p of [ann, bob]) {
        await waitScreen(p.page, 'Launch');
        await p.page.click('.launch-play');
        await waitScreen(p.page, 'Lobby');
      }
      // A slow start can miss this round's join and land in the next one, a minute later.
      await waitScreen(ann.page, 'LivePlaying', 90_000);
      await waitScreen(bob.page, 'LivePlaying', 90_000);
      // Under way: each sees the other move.
      await ann.page.waitForFunction(() => ((globalThis as unknown as { __bbLive?: { debugState(): { tick: number } } }).__bbLive?.debugState().tick ?? 0) > 60, null, { timeout: 20_000 });
      const a1 = await live(ann.page);
      const b1 = await live(bob.page);
      assert.equal(a1.players, 2);
      assert.notEqual(a1.mySlot, b1.mySlot);
      await ann.page.waitForTimeout(1_000);
      const a2 = await live(ann.page);
      const b2 = await live(bob.page);
      assert.ok(Math.abs(otherOf(a2).x - otherOf(a1).x) + Math.abs(otherOf(a2).y - otherOf(a1).y) > 200, 'ann sees bob move');
      assert.ok(Math.abs(otherOf(b2).x - otherOf(b1).x) + Math.abs(otherOf(b2).y - otherOf(b1).y) > 200, 'bob sees ann move');
      assert.equal(a2.net?.realtime, true, 'realtime connected');
      assert.ok((a2.net?.messages ?? 0) > 0, 'inputs arrive over realtime');
      // The chase pilots meet at a rally point carrying logs: a bump scatters them, drawn on both screens.
      for (const p of [ann, bob]) {
        await p.page.waitForFunction(
          () => {
            const g = globalThis as unknown as { __bbLiveView?: { drawnBumps: number; drawnScatter: number } };
            return (g.__bbLiveView?.drawnBumps ?? 0) >= 1 && (g.__bbLiveView?.drawnScatter ?? 0) >= 1;
          },
          null,
          { timeout: 30_000 }
        );
      }
      const bumped = await live(ann.page);
      assert.ok(bumped.beavers.some((b) => b.logsLost > 0), 'logs were knocked loose');
      assert.equal(await ann.page.locator('.live-chip').count(), 2, 'live standings in the HUD');
      // Results: the server's replay, identical for both, and equal to each device's own rollback.
      for (const p of [ann, bob]) {
        await waitScreen(p.page, 'LiveResults', 75_000);
        await p.page.waitForSelector('.page-live-results[data-state="confirmed"]', { timeout: 20_000 });
      }
      type Result = { server: { finalStateHash: string; standings: { slot: number; score: number; place: number; bumps: number; logsLost: number }[] }; local: { finalStateHash: string } };
      const ra = await ann.page.evaluate(() => (globalThis as unknown as { __bbLiveResult: Result }).__bbLiveResult);
      const rb = await bob.page.evaluate(() => (globalThis as unknown as { __bbLiveResult: Result }).__bbLiveResult);
      assert.equal(ra.server.finalStateHash, rb.server.finalStateHash, 'one server result');
      assert.deepEqual(ra.server.standings, rb.server.standings);
      assert.equal(ra.local.finalStateHash, ra.server.finalStateHash, "ann's prediction converged on the server's replay");
      assert.equal(rb.local.finalStateHash, rb.server.finalStateHash, "bob's prediction converged on the server's replay");
      assert.ok(ra.server.standings.some((s) => s.bumps > 0 && s.logsLost > 0));
      assert.equal(await ann.page.locator('.live-table tbody tr').count(), 2);
      // Column headings and values share an anchor; long names must not
      // push score columns out of the card on a narrow phone.
      for (const size of [{ width: 320, height: 740 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        await ann.page.setViewportSize(size);
        await ann.page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const alignment = await ann.page.evaluate(() => {
          const table = document.querySelector<HTMLTableElement>('.live-table')!;
          table.querySelector<HTMLElement>('.live-name-text')!.textContent = 'a_very_long_beaver_username';
          table.tBodies[0]!.rows[0]!.cells[3]!.textContent = '123';
          table.tBodies[0]!.rows[0]!.cells[4]!.textContent = '100';
          const centre = (r: DOMRect): number => r.left + r.width / 2;
          const issues: string[] = [];
          const heads = [...table.querySelectorAll('th')];
          for (const row of table.tBodies[0]!.rows) {
            [...row.cells].forEach((cell, i) => {
              const head = heads[i]!.querySelector('.icon, span')!.getBoundingClientRect();
              if (i === 1) {
                const name = cell.querySelector('.live-name-text')!.getBoundingClientRect();
                if (Math.abs(head.left - name.left) > 1) issues.push('name heading');
              } else {
                const range = document.createRange();
                range.selectNodeContents(cell.querySelector('.medal') ?? cell);
                const content = i === 0 ? cell.querySelector('.medal')!.getBoundingClientRect() : range.getBoundingClientRect();
                if (Math.abs(centre(head) - centre(content)) > 1) issues.push(`column ${i}: heading ${centre(head).toFixed(2)}, value ${centre(content).toFixed(2)}`);
              }
            });
          }
          return { issues, overflow: document.documentElement.scrollWidth > innerWidth };
        });
        if (process.env.BB_RESULT_SCREENSHOT) await ann.page.screenshot({ path: process.env.BB_RESULT_SCREENSHOT.replace('.png', `-${size.width}.png`) });
        assert.deepEqual(alignment, { issues: [], overflow: false }, `${size.width}px: aligned result columns`);
      }
      assert.match((await ann.page.textContent('.live-standing')) ?? '', /Your best today/);
      assert.match((await ann.page.textContent('.live-next')) ?? '', /Next round you can join starts in \d:\d\d/);
      assert.match((await ann.page.textContent('.live-again')) ?? '', /Race again/);
      assert.equal(await ann.page.getAttribute('.live-again', 'aria-label'), 'Join next round');
      assert.deepEqual([...ann.errors, ...bob.errors], []);
    } finally {
      await ann.context.close();
      await bob.context.close();
    }
  });

  it('keeps the live HUD clear on phones: standings, HUD stats, mini-map and toasts never overlap', async () => {
    await control('liveNext=16000');
    const phone = await open('hudann', '', { width: 390, height: 844 }, undefined, true);
    const bob = await open('hudbob', 'livepilot=chase', { width: 1280, height: 800 });
    const cy = await open('hudcy', 'livepilot=chase', { width: 1280, height: 800 });
    try {
      for (const p of [phone, bob, cy]) {
        await waitScreen(p.page, 'Launch');
        await p.page.click('.launch-play');
      }
      await waitScreen(phone.page, 'LivePlaying', 90_000);
      await phone.page.waitForFunction(() => ((globalThis as unknown as { __bbLive?: { debugState(): { tick: number } } }).__bbLive?.debugState().tick ?? 0) > 60, null, { timeout: 30_000 });
      for (const size of [{ width: 320, height: 640 }, { width: 360, height: 740 }, { width: 390, height: 844 }]) {
        const label = `${size.width}x${size.height}`;
        await phone.page.setViewportSize(size);
        await phone.page.waitForSelector('.minimap:not([hidden])', { timeout: 10_000 });
        await phone.page.waitForTimeout(400);
        // A real toast: Build away from any bridge says to move closer.
        await phone.page.tap('.build-btn');
        await phone.page.waitForSelector('.play-toast[data-show="true"]', { timeout: 5_000 });
        const report = await phone.page.evaluate(() => {
          type R = { name: string; l: number; t: number; r: number; b: number };
          const box = (el: Element, name: string): R => {
            const x = el.getBoundingClientRect();
            return { name, l: x.left, t: x.top, r: x.right, b: x.bottom };
          };
          const field = document.querySelector('.play-field')!.getBoundingClientRect();
          const chips = [...document.querySelectorAll('.live-chip')].map((el, i) => box(el, `chip ${i}`));
          const stats = [...document.querySelectorAll('.play-hud .hud-stat, .play-hud .hud-tools > *')].map((el, i) => box(el, `hud ${i}`));
          const map = document.querySelector('.minimap:not([hidden])');
          const toast = document.querySelector('.play-toast[data-show="true"]');
          const groups = [chips, stats, map ? [box(map, 'mini-map')] : [], toast ? [box(toast, 'toast')] : []];
          const overlaps: string[] = [];
          for (let g = 0; g < groups.length; g += 1) {
            for (let h = g + 1; h < groups.length; h += 1) {
              for (const a of groups[g]!) {
                for (const b of groups[h]!) {
                  if (a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5) overlaps.push(`${a.name} x ${b.name}`);
                }
              }
            }
          }
          const outside = chips.filter((c) => c.l < field.left - 0.5 || c.r > field.right + 0.5 || c.t < field.top - 0.5 || c.b > field.bottom + 0.5).map((c) => c.name);
          return { overlaps, outside, chips: chips.length, map: map !== null, toast: toast !== null, scroll: document.documentElement.scrollHeight > innerHeight };
        });
        const seated = (await live(phone.page)).players;
        assert.ok(seated >= 3, `${label}: at least our three beavers`);
        assert.equal(report.chips, seated, `${label}: a chip per beaver`);
        assert.ok(report.map && report.toast, `${label}: mini-map and toast on screen`);
        assert.deepEqual(report.overlaps, [], `${label}: nothing overlaps`);
        assert.deepEqual(report.outside, [], `${label}: chips stay in the field`);
        assert.equal(report.scroll, false, `${label}: no page scroll`);
        await phone.page.waitForSelector('.play-toast[data-show="true"]', { state: 'detached', timeout: 4_000 }).catch(() => undefined);
        await phone.page.waitForTimeout(1_700);
      }
      assert.deepEqual([...phone.errors, ...bob.errors, ...cy.errors], []);
    } finally {
      for (const p of [phone, bob, cy]) await p.context.close();
    }
  });

  it('lets a logged-out visitor race as a guest: a stand-in name, Guest badges, scored but never ranked (D-044, D-046)', async () => {
    await control('liveNext=16000');
    const guest = await open('none', 'livepilot=chase', { width: 390, height: 844 });
    const ann = await open('guestann', 'livepilot=chase', { width: 1280, height: 800 });
    try {
      await waitScreen(guest.page, 'Launch');
      assert.match((await guest.page.textContent('.launch-play')) ?? '', /Race live/);
      assert.equal(await guest.page.getAttribute('.page-launch .status .mode-badge', 'data-mode'), 'guest');
      assert.equal(await guest.page.locator('.page-launch .sign-in').count(), 1, 'sign in to rank stays offered');
      for (const p of [guest, ann]) {
        await waitScreen(p.page, 'Launch');
        await p.page.click('.launch-play');
      }
      await waitScreen(guest.page, 'Lobby');
      await guest.page.waitForSelector('.lobby-beaver[data-me="true"]', { timeout: 10_000 });
      assert.equal(await guest.page.getAttribute('.lobby-kind .mode-badge', 'data-mode'), 'guest');
      const myName = (await guest.page.textContent('.lobby-beaver[data-me="true"] .lobby-name')) ?? '';
      assert.match(myName, /^[A-Z][a-z]+ [A-Z][a-z]+$/, 'a friendly stand-in, never an ID');
      await waitScreen(guest.page, 'LivePlaying', 90_000);
      await waitScreen(ann.page, 'LivePlaying', 90_000);
      assert.equal(await guest.page.getAttribute('.play-hud .mode-badge', 'data-mode'), 'guest');
      // Everyone's chips name the guest; no marker shape stands in for anyone.
      await ann.page.waitForFunction((name) => [...document.querySelectorAll('.live-chip-name')].some((el) => el.textContent === name), myName, { timeout: 10_000 });
      assert.equal(await ann.page.locator('.live-chip .slot-dot, .lobby-stump .slot-dot').count(), 0);
      for (const p of [guest, ann]) {
        await waitScreen(p.page, 'LiveResults', 75_000);
        await p.page.waitForSelector('.page-live-results[data-state="confirmed"]', { timeout: 20_000 });
      }
      type Result = { server: { standings: { displayName: string }[]; me: { guest: boolean; dailyRank: number | null } | null } };
      const mine = await guest.page.evaluate(() => (globalThis as unknown as { __bbLiveResult: Result }).__bbLiveResult);
      assert.ok(mine.server.standings.some((s) => s.displayName === myName), 'the guest is in the standings');
      assert.deepEqual([mine.server.me?.guest, mine.server.me?.dailyRank], [true, null]);
      assert.equal(await guest.page.locator('.live-standing .live-guest').count(), 1, 'a Guest chip');
      const standing = (await guest.page.textContent('.live-standing')) ?? '';
      assert.match(standing, /Sign in to rank/);
      assert.doesNotMatch(standing, /Your best today|Rank \d/, 'never a daily best or rank');
      assert.match((await ann.page.textContent('.live-standing')) ?? '', /Your best today/);
      const board = (await (await fetch(`${base}/api/leaderboard`, { headers: { cookie: 'u=guestann' } })).json()) as { rows: { displayName: string }[] };
      assert.ok(board.rows.some((r) => r.displayName === 'guestann'), 'the player is ranked');
      assert.ok(!board.rows.some((r) => r.displayName === myName), 'the guest is not');
      assert.deepEqual([...guest.errors, ...ann.errors], []);
    } finally {
      await guest.context.close();
      await ann.context.close();
    }
  });

  it('plays on polling without realtime, steers by keyboard, shows reconnecting and resumes after reopening', async () => {
    await control('liveNext=16000&realtime=0');
    const ann = await open('pollann', 'livepilot=patrol', { width: 390, height: 844 });
    const bob = await open('pollbob', '', { width: 1280, height: 800 });
    try {
      for (const p of [ann, bob]) {
        await waitScreen(p.page, 'Launch');
        await p.page.click('.launch-play');
      }
      await waitScreen(bob.page, 'LivePlaying', 90_000);
      await waitScreen(ann.page, 'LivePlaying', 90_000);
      await bob.page.waitForFunction(() => ((globalThis as unknown as { __bbLive?: { debugState(): { tick: number } } }).__bbLive?.debugState().tick ?? 0) > 45, null, { timeout: 20_000 });
      const b0 = await live(bob.page);
      assert.equal(b0.net?.realtime, false);
      assert.equal(b0.net?.status, 'polling');
      // Bob holds a key; ann (east pilot) moves on her own. Each sees the other through polling.
      await bob.page.keyboard.down('ArrowDown');
      await bob.page.waitForTimeout(1_500);
      await bob.page.keyboard.up('ArrowDown');
      await bob.page.waitForTimeout(600);
      const b1 = await live(bob.page);
      assert.ok(b1.beavers[b1.mySlot]!.y > b0.beavers[b0.mySlot]!.y + 1_000, 'the keyboard steered bob south');
      // Polling brings bob's samples to ann within a second or so (longer on a loaded machine).
      const bobY = b1.beavers[b1.mySlot]!.y;
      await ann.page.waitForFunction(
        (want) => {
          const d = (globalThis as unknown as { __bbLive: { debugState(): { mySlot: number; beavers: { slot: number; y: number }[] } } }).__bbLive.debugState();
          const other = d.beavers.find((b) => b.slot !== d.mySlot);
          return other !== undefined && Math.abs(other.y - want) < 400;
        },
        bobY,
        { timeout: 8_000 }
      );
      assert.ok((await otherSpread(bob.page, 2_000)) > 1_500, 'bob sees ann patrol east and west');

      // A dropped connection: every request fails for a moment.
      await control('fail=1');
      await bob.page.waitForSelector('.live-banner:not([hidden])', { timeout: 8_000 });
      await control('fail=0');
      await bob.page.waitForSelector('.live-banner[hidden]', { state: 'attached', timeout: 8_000 });

      // Reopen mid-match: same device storage, straight back into the running race.
      const before = await live(bob.page);
      await bob.page.close();
      const again = await open('pollbob', '', { width: 1280, height: 800 }, bob.context);
      await waitScreen(again.page, 'LivePlaying', 20_000);
      await again.page.waitForTimeout(800);
      const resumed = await live(again.page);
      assert.equal(resumed.mySlot, before.mySlot);
      assert.ok(resumed.tick > before.tick, `resumed at tick ${resumed.tick}, past ${before.tick}`);
      assert.ok(resumed.beavers[resumed.mySlot]!.y > b0.beavers[b0.mySlot]!.y + 1_000, 'the samples sent before reopening still count');
      assert.equal(await screen(ann.page), 'LivePlaying');
      assert.deepEqual([...ann.errors, ...again.errors].filter((e) => !/503|unavailable/i.test(e)), []);
    } finally {
      await control('realtime=1&fail=0');
      await ann.context.close();
      await bob.context.close();
    }
  });
  it('recovers a mobile lobby when the embedded fetch transport ignores abort', async () => {
    await control('liveNext=16000&realtime=0');
    const ann = await open('stalled-mobile', '', { width: 390, height: 844 }, undefined, true);
    try {
      await ann.page.evaluate(() => {
        const g = globalThis as unknown as { __holdSnapshots: boolean; __snapshotStarts: number };
        g.__holdSnapshots = true;
        g.__snapshotStarts = 0;
        const original = globalThis.fetch.bind(globalThis);
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          if (g.__holdSnapshots && String(input).includes('/api/live/match/')) {
            g.__snapshotStarts++;
            // Deliberately ignores init.signal, as an embedded transport can.
            return new Promise<Response>(() => undefined);
          }
          return original(input, init);
        }) as typeof fetch;
      });
      await waitScreen(ann.page, 'Launch');
      await ann.page.click('.launch-play');
      await waitScreen(ann.page, 'Lobby');
      await ann.page.waitForFunction(() => (globalThis as unknown as { __snapshotStarts: number }).__snapshotStarts >= 2, null, { timeout: 15_000 });
      assert.equal(await ann.page.locator('.lobby-leave').isEnabled(), true, 'connection trouble never traps the player');
      await ann.page.evaluate(() => { (globalThis as unknown as { __holdSnapshots: boolean }).__holdSnapshots = false; });
      await waitScreen(ann.page, 'LivePlaying', 25_000);
      const result = await ann.page.evaluate(() => {
        const g = globalThis as unknown as { __bbLive: { session: { players: unknown[] } }; __bbScene: { game: { renderer: { type: number } } } };
        return { players: g.__bbLive.session.players.length, renderer: g.__bbScene.game.renderer.type };
      });
      assert.ok(result.renderer === 1 || result.renderer === 2);
      assert.ok(result.players >= 1);
      assert.deepEqual(ann.errors, []);
    } finally {
      await control('realtime=1');
      await ann.context.close();
    }
  });

  it('leaves a stalled game download with a recoverable error instead of an endless starting lobby', async () => {
    if (!browser) throw new Error('no browser');
    await control('liveNext=16000&realtime=0');
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await context.addCookies([{ name: 'u', value: 'stalled-assets', url: base }]);
      await context.addInitScript(() => localStorage.setItem('bb:settings', JSON.stringify({ sound: false, reducedMotion: true, helpSeen: true })));
      let held = 0;
      await context.route('**/phaser.js', () => { held++; });
      const ann = await open('stalled-assets', '', { width: 390, height: 844 }, context, true);
      await waitScreen(ann.page, 'Launch');
      await ann.page.click('.launch-play');
      await waitScreen(ann.page, 'Lobby');
      await waitScreen(ann.page, 'RecoverableError', 40_000);
      assert.ok(held > 0, 'the game engine request really was stalled');
      assert.ok(await ann.page.getByRole('button').count() > 0, 'recovery actions stay available');
      assert.deepEqual(ann.errors, []);
    } finally {
      await control('realtime=1');
      await context.close();
    }
  });

});
