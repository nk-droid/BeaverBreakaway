/**
 * Browser tests for the moderator tools (A70), run by `npm run test:browser`
 * (which builds first). They start the preview harness against the real app
 * (in-memory fakes, no Reddit calls) on a free port, drive system Chrome
 * with playwright-core, and stop the harness by its PID. Harness user
 * `u=mod` is a moderator; `u=ann` is a player.
 *
 * Set BB_SHOTS_DIR to save screenshots of the tools.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { buildValidationReport, materialize, parseTemplate } from '../../src/shared/challenges/index.ts';
import type { ContentView, ModDayView, ModQueueDay, ModStatus, PublicationView } from '../../src/shared/contracts/api.ts';
import { withContentHash, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { DAY_MS, addDays, dayKeyOf, dayStartMs, isoOf } from '../../src/shared/contracts/time.ts';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `system Chrome not found at ${CHROME}`;
const SHOTS = process.env.BB_SHOTS_DIR ?? null;

const SIZES = {
  phone: { width: 390, height: 844 },
  landscape: { width: 844, height: 390 },
  desktop: { width: 1280, height: 800 },
} as const;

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

type Session = { context: BrowserContext; page: Page; errors: string[]; requests: string[] };

const open = async (size: { width: number; height: number }, user: string): Promise<Session> => {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
  await context.addCookies([{ name: 'u', value: user, url: base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await page.goto(`${base}/game.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => ['Help', 'Launch'].includes(document.getElementById('app')?.dataset.screen ?? ''));
  if ((await page.evaluate(() => document.getElementById('app')?.dataset.screen)) === 'Help') await page.click('.help-done');
  await page.waitForFunction(() => document.getElementById('app')?.dataset.screen === 'Launch');
  return { context, page, errors, requests };
};

const shot = async (page: Page, name: string): Promise<void> => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

/** Every visible button inside `scope` is at least 44 x 44 CSS px. */
const assertTapTargets = async (page: Page, scope: string, label: string): Promise<void> => {
  const small = await page.evaluate(
    (selector) =>
      [...document.querySelectorAll(`${selector} button, ${selector} input, ${selector} select, ${selector} textarea`)]
        .filter((el) => (el as HTMLElement).checkVisibility() && (el as HTMLInputElement).type !== 'checkbox')
        .map((el) => ({ text: el.textContent?.trim() || el.id, ...el.getBoundingClientRect().toJSON() }) as { text: string; width: number; height: number })
        .filter((b) => b.width < 44 || b.height < 44),
    scope
  );
  assert.deepEqual(small, [], `${label}: controls below 44 px`);
};

const assertNoPageScroll = async (page: Page, label: string): Promise<void> => {
  const m = await page.evaluate(() => {
    const el = document.documentElement;
    return { sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight };
  });
  assert.ok(m.sw <= m.cw && m.sh <= m.ch, `${label}: page scrolls (${JSON.stringify(m)})`);
};

/** A valid manifest for tomorrow, numbered from the harness launch day (today). */
const tomorrowManifest = (): DailyManifest => {
  const fixture = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;
  const { contentHash: _old, ...body } = fixture;
  const day = addDays(dayKeyOf(Date.now()), 1);
  const start = dayStartMs(day);
  return withContentHash({
    ...body,
    challengeId: `bb-browser-${day}`,
    title: 'Browser Bend',
    dailyNumber: 2,
    dayKey: day,
    opensAt: isoOf(start),
    closesAt: isoOf(start + DAY_MS),
  });
};

const panel = '[data-testid="mod-panel"]';

/**
 * A fresh install for the guided flow: no launch day, nothing prepared. The
 * harness always seeds a frozen day, so these tests answer /api/mod/* from a
 * small state machine with a real materialized manifest and report (the
 * server side of the same flow is covered by tests/integration/mod-prepare).
 */
const freshInstall = async (page: Page): Promise<{ calls: { path: string; body: unknown }[]; manifest: DailyManifest; today: string }> => {
  const today = dayKeyOf(Date.now());
  const parsed = parseTemplate(JSON.parse(readFileSync(new URL('../../content/templates/mill-creek.json', import.meta.url), 'utf8')) as unknown);
  if (!parsed.ok) throw new Error('template');
  const manifest = materialize(parsed.value, { dayKey: today, dailyNumber: 1 });
  const report = buildValidationReport(manifest, isoOf(Date.now()), { invariantStride: 3 });
  const state = { launchDay: null as string | null, prepared: false, approved: false, published: false };
  const calls: { path: string; body: unknown }[] = [];
  const publication = (): PublicationView => ({
    dayKey: today,
    challengeId: manifest.challengeId,
    contentHash: manifest.contentHash,
    state: 'PUBLISHED',
    attemptId: 'attempt1',
    postId: 't3_mocked',
    lastTransitionAt: isoOf(Date.now()),
    error: null,
    duplicates: [],
  });
  const day = (dayKey: string, live: boolean): ModDayView => ({
    dayKey,
    publication: live ? publication() : null,
    uncertain: false,
    needsModerator: false,
    competition: { state: 'OPEN', challengeId: live ? manifest.challengeId : null, title: live ? manifest.title : null, dailyNumber: live ? 1 : null, voidReason: null },
    post: live ? { postId: 't3_mocked', canonical: true, removed: false } : null,
  });
  const status = (): ModStatus => {
    const week: ModQueueDay[] = Array.from({ length: 7 }, (_, i) => ({
      dayKey: addDays(today, i),
      dailyNumber: state.launchDay ? i + 1 : null,
      entry:
        i === 0 && state.approved
          ? { dayKey: today, challengeId: manifest.challengeId, title: manifest.title, contentHash: manifest.contentHash, state: state.published ? 'FROZEN' : 'APPROVED', approvedBy: 'mod', approvedAt: isoOf(Date.now()) }
          : null,
      frozenChallengeId: i === 0 && state.published ? manifest.challengeId : null,
      candidates:
        i === 0 && state.prepared && !state.approved
          ? [{ contentHash: manifest.contentHash, dayKey: today, challengeId: manifest.challengeId, title: manifest.title, state: 'VALIDATED', ok: true, errors: 0, warnings: 0, importedAt: isoOf(Date.now()) }]
          : [],
    }));
    return {
      today,
      settings: { publishingEnabled: false, launchDay: state.launchDay },
      publication: state.published ? publication() : null,
      queue: week.flatMap((d) => (d.entry ? [d.entry] : [])),
      queueWarning: true,
      health: [],
      recentAudit: [],
      serverNow: isoOf(Date.now()),
      days: [day(addDays(today, -1), false), day(today, state.published)],
      week,
      imports: [],
      audit: [],
      storage: { ok: true, failing: [] },
      cleanup: { backlog: 0, backlogCapped: false, lastCompletedAt: null, inProgress: false },
      bundled: 7,
    };
  };
  await page.route('**/api/mod/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    calls.push({ path, body });
    let payload: unknown;
    if (path === '/api/mod/status') payload = status();
    else if (path === '/api/mod/settings') {
      state.launchDay = (body?.launchDay as string | undefined) ?? state.launchDay;
      payload = { status: 'updated', settings: { publishingEnabled: false, launchDay: state.launchDay } };
    } else if (path === '/api/mod/challenges/prepare') {
      state.prepared = true;
      payload = {
        startDay: today,
        days: 7,
        anchorDay: today,
        launchDay: state.launchDay,
        results: Array.from({ length: 7 }, (_, i) => ({ dayKey: addDays(today, i), dailyNumber: i + 1, templateId: 'mill-creek', status: 'imported', contentHash: i === 0 ? manifest.contentHash : null, state: 'VALIDATED', approvedHash: null, detail: null })),
      };
    } else if (path.startsWith('/api/mod/content/')) {
      const view: ContentView = { contentHash: manifest.contentHash, state: state.approved ? 'APPROVED' : 'VALIDATED', manifest, report, importedAt: isoOf(Date.now()), approvedBy: null, approvedAt: null };
      payload = view;
    } else if (path === '/api/mod/challenges/approve') {
      state.approved = true;
      payload = { dayKey: today, contentHash: manifest.contentHash, status: 'approved', replaced: null };
    } else if (path === '/api/mod/daily/ensure') {
      state.published = true;
      payload = { result: { dayKey: today, status: 'published', state: 'PUBLISHED', postId: 't3_mocked', attemptId: 'attempt1', detail: null, created: true, duplicates: [] }, publication: publication() };
    } else {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'NOT_FOUND', message: path, retryable: false }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
  });
  return { calls, manifest, today };
};

describe('moderator tools in the browser', { skip }, () => {
  before(async () => {
    await startHarness();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
    await stopHarness();
  });

  it('a player never sees or downloads the tools, and the server refuses them anyway', async () => {
    const { context, page, errors, requests } = await open(SIZES.desktop, 'ann');
    try {
      assert.equal(await page.locator('[data-testid="mod-entry"]').count(), 0);
      assert.ok(!requests.some((path) => path.includes('panel')), 'the moderator chunk was requested by a player');
      assert.deepEqual(errors, []);
      // The routes refuse a player even when called directly (these 403s log console errors on purpose).
      const reply = await page.evaluate(async () => {
        const response = await fetch('/api/mod/status', { headers: { 'x-role': 'moderator' } });
        return { status: response.status, body: (await response.json()) as { code: string } };
      });
      assert.equal(reply.status, 403);
      assert.equal(reply.body.code, 'MOD_REQUIRED');
      const forged = await page.evaluate(async () => {
        const response = await fetch('/api/mod/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ publishingEnabled: true, isModerator: true }),
        });
        return (await response.json()) as { code: string };
      });
      assert.equal(forged.code, 'MOD_REQUIRED');
    } finally {
      await context.close();
    }
  });

  it('a moderator opens the tools, imports a manifest, reviews it and approves its exact hash', async () => {
    const { context, page, errors, requests } = await open(SIZES.desktop, 'mod');
    try {
      const entry = page.locator('[data-testid="mod-entry"]');
      assert.equal(await entry.count(), 1);
      assert.ok(!requests.some((path) => path.includes('panel')), 'the tools load only on demand');
      await entry.click();
      await page.waitForSelector(`${panel}[open]`);
      assert.ok(requests.some((path) => path.endsWith('/panel.js')));
      await page.waitForFunction(() => document.querySelector('.mod-card h3')?.textContent?.startsWith('Today, '));
      const today = await page.textContent(`${panel} .mod-body`);
      assert.match(today ?? '', /Daily #1 · The Shortcut/);
      assert.match(today ?? '', /Automatic posting/);
      assert.equal(await page.getAttribute('#mod-tab-today', 'aria-selected'), 'true');
      await assertTapTargets(page, panel, 'today');
      await shot(page, 'mod-today-desktop');

      // Keyboard: arrow keys move between tabs.
      await page.focus('#mod-tab-today');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'mod-tab-queue');
      await page.waitForSelector('.mod-queue-row');
      assert.equal(await page.locator('.mod-queue-row').count(), 7);
      assert.match((await page.textContent(`${panel} .mod-body`)) ?? '', /Fewer than 3 approved future days/);
      await shot(page, 'mod-queue-warning-desktop');

      const manifest = tomorrowManifest();
      await page.click('#mod-tab-import');
      await page.fill('.mod-json', JSON.stringify(manifest, null, 2));
      await page.click('text=Validate and import');
      await page.waitForSelector('[data-testid="mod-import-result"]', { timeout: 20_000 });
      const result = (await page.textContent('[data-testid="mod-import-result"]')) ?? '';
      assert.match(result, /VALIDATED/);
      assert.ok(result.includes(manifest.contentHash), 'the exact hash is shown');
      assert.match(result, /Simulated baseline routes/);

      await page.click('text=Review and approve in the queue');
      await page.waitForSelector('.mod-review canvas.map-preview');
      await page.waitForSelector(`text=Approve this exact hash for ${manifest.dayKey}`);
      await shot(page, 'mod-review-desktop');
      await page.click(`text=Approve this exact hash for ${manifest.dayKey}`);
      await page.waitForFunction(() => /Approved exactly/.test(document.querySelector('.mod-live')?.textContent ?? ''));
      const row = page.locator(`.mod-queue-row[data-day="${manifest.dayKey}"]`);
      assert.match((await row.textContent()) ?? '', /APPROVED/);
      assert.ok(((await row.textContent()) ?? '').includes(manifest.contentHash));

      await page.click('#mod-tab-health');
      await page.waitForSelector('text=Audit history');
      const audit = (await page.textContent(`${panel} .mod-body`)) ?? '';
      assert.match(audit, /content\.approve/);
      assert.match(audit, /content\.import/);
      await shot(page, 'mod-health-desktop');

      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[data-testid="mod-panel"]'));
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'mod-entry');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it("guides a fresh install from an unset launch day to today's live post with explicit approval", async () => {
    const { context, page, errors } = await open(SIZES.desktop, 'mod');
    try {
      const { calls, manifest, today } = await freshInstall(page);
      await page.click('[data-testid="mod-entry"]');
      const guide = page.locator('[data-testid="mod-guide"]');
      await guide.waitFor();
      assert.match((await guide.textContent()) ?? '', /No launch day is set/);
      await assertTapTargets(page, '[data-testid="mod-guide"]', 'guide');
      await shot(page, 'mod-guide-1-launch-day');

      await page.click('text=Set the launch day to today');
      await page.waitForFunction(() => /Launch day set to today/.test(document.querySelector('.mod-live')?.textContent ?? ''));
      await page.click('[data-testid="mod-guide-prepare"]');
      await page.waitForSelector('[data-testid="mod-guide"] canvas.map-preview');
      const approve = page.locator(`[data-testid="mod-guide"] >> text=Approve this exact hash for ${today}`);
      await approve.waitFor();
      assert.ok(((await guide.textContent()) ?? '').includes(manifest.contentHash), 'the exact hash is shown before approval');
      assert.equal(await page.isDisabled('[data-testid="mod-guide-create"]'), true, 'create waits for approval');
      await shot(page, 'mod-guide-2-review');

      await approve.click();
      await page.waitForFunction(() => !(document.querySelector('[data-testid="mod-guide-create"]') as HTMLButtonElement | null)?.disabled);
      await shot(page, 'mod-guide-3-approved');
      await page.click('[data-testid="mod-guide-create"]');
      await page.waitForFunction(() => /Posted t3_mocked/.test(document.querySelector('.mod-live')?.textContent ?? ''));
      assert.equal(await guide.count(), 0, 'the guide disappears once today is live');
      await shot(page, 'mod-guide-4-live');

      const mutations = calls.filter((call) => call.path !== '/api/mod/status' && !call.path.startsWith('/api/mod/content/'));
      assert.deepEqual(mutations, [
        { path: '/api/mod/settings', body: { launchDay: today } },
        { path: '/api/mod/challenges/prepare', body: {} },
        { path: '/api/mod/challenges/approve', body: { dayKey: today, contentHash: manifest.contentHash } },
        { path: '/api/mod/daily/ensure', body: { dayKey: today } },
      ]);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('fits a phone and a short landscape screen with large targets', async () => {
    for (const [name, size] of Object.entries({ phone: SIZES.phone, landscape: SIZES.landscape })) {
      const { context, page, errors } = await open(size, 'mod');
      try {
        await assertNoPageScroll(page, `${name} launch`);
        await page.click('[data-testid="mod-entry"]');
        await page.waitForSelector(`${panel}[open] .mod-card`);
        await assertNoPageScroll(page, `${name} panel`);
        await assertTapTargets(page, panel, name);
        const box = await page.locator(panel).boundingBox();
        assert.ok(box && box.width <= size.width && box.height <= size.height, `${name}: panel exceeds the viewport`);
        await shot(page, `mod-today-${name}`);
        await page.click('#mod-tab-rankings');
        await page.waitForSelector('text=Rankings (moderators only)');
        await page.waitForFunction(() => /ranked player/.test(document.querySelector('[data-testid="mod-panel"] .mod-body')?.textContent ?? ''));
        await shot(page, `mod-rankings-${name}`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });
});
