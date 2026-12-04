/**
 * The first-paint loading scene and the feed card skeleton, as authored:
 * game.html's inline valley is the very art of public/assets/ui/valley.svg
 * (so the hand-off to the body backdrop never changes a pixel), its steps
 * and first tip are the ones the shell drives, nothing in either page needs
 * an inline script or style attribute, and the extra markup stays small.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { STEP_LABELS, TIPS } from '../../src/client/shell/views/loading.ts';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const game = read('src/client/game.html');
const splash = read('src/client/splash.html');

/** An SVG body with comments and whitespace between tags removed. */
const normalize = (svg: string): string =>
  svg
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .trim();

describe('the first-paint loading scene in game.html', () => {
  it('inlines exactly the backdrop art of valley.svg, with its ids namespaced', () => {
    const file = read('public/assets/ui/valley.svg');
    const open = file.indexOf('>', file.indexOf('<svg')) + 1;
    const fromFile = normalize(file.slice(open, file.lastIndexOf('</svg>')));
    const match = /<svg class="boot-valley" viewBox="0 0 400 300" preserveAspectRatio="xMidYMax slice" aria-hidden="true">([\s\S]*?)<\/svg>/.exec(game);
    assert.ok(match, 'game.html has the inline valley with the backdrop framing');
    const inline = normalize(match[1]!)
      .replace(/id="v([^"]+)"/g, 'id="$1"')
      .replace(/url\(#v([^)]+)\)/g, 'url(#$1)')
      .replace(/href="#v([^"]+)"/g, 'href="#$1"');
    assert.equal(inline, fromFile, 'regenerate the inline copy when valley.svg changes');
    assert.match(read('src/client/styles/base.css'), /url\('\/assets\/ui\/valley\.svg'\) center bottom \/ cover/, 'the body backdrop frames it the same way');
  });

  it('shows the steps the shell drives, in order, and the first tip', () => {
    const steps = [...game.matchAll(/<li data-step="(\w+)"[^>]*>([^<]+)<\/li>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(steps, [
      ['join', STEP_LABELS.join],
      ['game', STEP_LABELS.game],
      ['paint', STEP_LABELS.paint],
    ]);
    assert.match(game, /<li data-step="join" data-state="active">/, 'joining the river is under way from the first frame');
    assert.match(game, new RegExp(`<p class="boot-tip"><b>Tip</b> <span>${TIPS[0]!.replace('.', '\\.')}</span></p>`));
    assert.match(game, /Still loading… slow connection\?/);
    assert.match(game, /<h1 id="boot-title" class="boot-title">Loading the river…<\/h1>/);
  });

  it('keeps tips short and true to the rules', () => {
    assert.ok(TIPS.length >= 6);
    for (const tip of TIPS) {
      assert.ok(tip.length <= 52, `short enough for two lines on a phone: ${tip}`);
      assert.match(tip, /^[A-Z].*\.$/);
    }
    assert.equal(new Set(TIPS).size, TIPS.length);
    // The rules each tip leans on (GAMEPLAY and BACKEND_AND_LEADERBOARDS).
    const spec = read('docs/spec/GAMEPLAY.md') + read('docs/spec/BACKEND_AND_LEADERBOARDS.md');
    assert.match(spec, /Logs still carried at timeout score zero/);
    assert.match(spec, /building a bridge consumes carried logs/);
    assert.match(spec, /competition ranks such as 1, 1, 3/);
    assert.match(spec, /banks all carried inventory in one deterministic action/);
    assert.match(spec, /When full, leave nearby logs on the map/);
    assert.match(spec, /One banked log equals one point/);
    assert.match(spec, /Store only each player's best accepted score/);
  });
});

describe('the pages paint without scripts or inline styles', () => {
  for (const [name, html] of [
    ['game.html', game],
    ['splash.html', splash],
  ] as const) {
    it(`${name} needs no inline script or style attribute (safe under a strict content policy)`, () => {
      assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, 'no inline script');
      assert.equal(/\sstyle=/.test(html), false, 'no style attributes');
      assert.equal(/<style/.test(html), false, 'no inline style sheets: the boot styles ship in the render-blocking CSS');
      assert.equal(/data:image/.test(html), false);
    });
  }

  it('stays small: the scene adds well under 6 KB of gzip to game.html, the skeleton under 1 KB to splash.html', () => {
    const gz = (text: string): number => gzipSync(text, { level: 9 }).length;
    assert.ok(gz(game) < 4096, `game.html is ${gz(game)} bytes gzip`);
    assert.ok(gz(splash) < 1024, `splash.html is ${gz(splash)} bytes gzip`);
  });

  it('gives the feed card skeleton the launch card’s own structure, so nothing moves when it mounts', () => {
    const card = read('src/client/shell/launch-card.ts');
    for (const cls of ['card', 'brand', 'day', 'card-title', 'preview-wrap', 'twist', 'status', 'mode-badge', 'status-text', 'actions', 'card-foot', 'next']) {
      assert.match(splash, new RegExp(`class="${cls}[" ]`), `splash.html has .${cls}`);
      assert.match(card, new RegExp(`class: '${cls}[' ]`), `the launch card has .${cls}`);
    }
    assert.match(splash, /<article class="card" data-loading/);
    assert.match(splash, /<span class="preview-skeleton"><\/span>/);
    assert.match(card, /class: 'preview-skeleton'/);
  });
});
