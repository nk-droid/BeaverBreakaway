/**
 * The live-match art (art lane), run by `npm run test:browser`: a preview
 * sheet bundled from tests/browser/fixtures/rivals-sheet.ts paints the
 * eight slots on grass and along the river at phone scale, the hats up
 * close, the bonk, scatter and TAKEN effects in full and reduced motion,
 * name tags and mini-map markers. The slot atlases keep the solo atlas's
 * layout, every hat changes the beaver and no two slots look alike, and the
 * painting cost is measured. Set BB_SHOTS_DIR to save the sheet as a PNG.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { build } from 'vite';
import { randomName } from '../../src/shared/names.ts';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const skip = existsSync(CHROME) ? false : `Chrome not found at ${CHROME}`;
const ORIGIN = 'http://rivals.preview';

let browser: Browser | null = null;
let code = '';

/** Bundles the preview sheet in memory (no files written). */
const bundle = async (): Promise<string> => {
  const out = await build({
    configFile: false,
    logLevel: 'silent',
    root: ROOT,
    build: {
      write: false,
      minify: false,
      target: 'es2022',
      lib: { entry: join(ROOT, 'tests/browser/fixtures/rivals-sheet.ts'), formats: ['es'], fileName: 'sheet' },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]) as { output?: { type: string; code?: string }[] }[];
  const chunk = outputs.flatMap((o) => o.output ?? []).find((o) => o.type === 'chunk' && o.code);
  if (!chunk?.code) throw new Error('the preview sheet did not bundle');
  return chunk.code;
};

type Sheet = {
  ready: boolean;
  atlases: { slot: number; w: number; h: number; frames: number; sameFrames: boolean }[];
  base: { w: number; h: number; frames: number };
  hatPixels: number[];
  minPairPixels: number;
  tags: { slot: number; text: string; kind: string; width: number }[];
  measures: Record<string, number[]>;
};

describe('live-match art in the browser', { skip }, () => {
  before(async () => {
    code = await bundle();
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  });

  after(async () => {
    await browser?.close();
  });

  it('paints eight distinct slots on the solo atlas layout, with tags, effects and markers', async () => {
    if (!browser) throw new Error('no browser');
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await page.route(`${ORIGIN}/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/sheet.js') return route.fulfill({ contentType: 'text/javascript', body: code });
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><style>body{margin:12px;background:#fff6e3;font:600 13px system-ui;color:#3a2313}h2{font-size:13px;margin:14px 0 6px}canvas{display:block;border-radius:6px}</style><script type="module" src="/sheet.js"></script>',
      });
    });
    try {
      await page.goto(`${ORIGIN}/`);
      await page.waitForFunction(() => (globalThis as unknown as { __sheet?: { ready: boolean } }).__sheet?.ready === true, null, { timeout: 30_000 });
      const sheet = await page.evaluate(() => (globalThis as unknown as { __sheet: Sheet }).__sheet);
      assert.equal(sheet.atlases.length, 8);
      for (const a of sheet.atlases) {
        assert.deepEqual([a.w, a.h, a.frames], [sheet.base.w, sheet.base.h, sheet.base.frames], `slot ${a.slot}: the solo atlas's size and frame count`);
        assert.equal(a.sameFrames, true, `slot ${a.slot}: the same frame names and rectangles`);
      }
      for (const [slot, n] of sheet.hatPixels.entries()) assert.ok(n > 300, `slot ${slot}: the hat changes the beaver (${n} px)`);
      assert.ok(sheet.minPairPixels > 200, `no two slots look alike (${sheet.minPairPixels} px apart at least)`);
      const long = sheet.tags.find((t) => t.slot === 4)!;
      assert.match(long.text, /…$/);
      assert.ok([...long.text].length <= 12 && long.width <= 120, `a long name is shortened (${long.text}, ${long.width} px)`);
      assert.deepEqual(
        sheet.tags.map((t) => [t.text, t.kind]),
        [
          [long.text, 'player'],
          ['Deleted player', 'deleted'],
          [randomName('slot:7'), 'player'],
          ['You', 'me'],
          ['mossy', 'player'],
        ]
      );
      for (const name of ['bb-rival-atlas', 'bb-me-ring', 'bb-name-tag', 'bb-bonk-star', 'bb-taken-badge']) assert.ok((sheet.measures[name]?.length ?? 0) > 0, `${name} is measured`);
      assert.equal(sheet.measures['bb-rival-atlas']!.length, 8);
      console.log(`painting cost (ms): ${JSON.stringify(sheet.measures)}`);
      assert.deepEqual(errors, []);
      const dir = process.env.BB_SHOTS_DIR;
      if (dir) {
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: join(dir, 'rivals-sheet-390.png'), fullPage: true });
        const panels = page.locator('canvas');
        for (let i = 0; i < (await panels.count()); i += 1) await panels.nth(i).screenshot({ path: join(dir, `rivals-panel-${i}.png`) });
      }
    } finally {
      await context.close();
    }
  });
});
