/**
 * Live name tags (art lane): the words on a tag (me, a deleted seat, a
 * missing name's stand-in, the 12-character rule, hidden characters), contrast on
 * every ground, and the stacking that lifts overlapping tags apart.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PALETTE } from '../../src/client/game/art/core.ts';
import { COMPACT_MAX_CHARS, DELETED_PLAYER_NAME, NAME_MAX_CHARS, nameTagText, stackTags, TAG_STYLE, type TagBox } from '../../src/client/game/art/nametags.ts';
import { LIVE_TOMBSTONE_NAME } from '../../src/server/storage/live.ts';
import { randomName, seatName } from '../../src/shared/names.ts';

const hex = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
/** An rgba() or #hex colour composited over an opaque ground, as #hex. */
const over = (color: string, ground: string): string => {
  const m = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(color);
  if (!m) return color;
  const a = Number(m[4]);
  const g = hex(ground);
  return `#${[1, 2, 3].map((i) => Math.round(Number(m[i]) * a + g[i - 1]! * (1 - a)).toString(16).padStart(2, '0')).join('')}`;
};
const lum = (h: string): number => {
  const c = hex(h).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a: string, b: string): number => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

const GROUNDS = [PALETTE.grass, PALETTE.grassDark, PALETTE.grassDeep, PALETTE.grassLight, PALETTE.grassSun, PALETTE.waterShallow, PALETTE.waterMid, PALETTE.waterDeep, PALETTE.path, PALETTE.treeDark];

describe('live name tags', () => {
  it('say You on my own beaver, keep the server’s tombstone for a deleted seat, and give a missing name a stand-in', () => {
    assert.equal(DELETED_PLAYER_NAME, LIVE_TOMBSTONE_NAME, 'the same words the server stores');
    assert.deepEqual(nameTagText('beaverqueen', 3, { me: true }), { text: 'You', kind: 'me' });
    assert.deepEqual(nameTagText('Deleted player', 2), { text: 'Deleted player', kind: 'deleted' });
    // A stand-in, the same on every device: the seat's when the caller knows the match, else the slot's.
    assert.deepEqual(nameTagText('', 4, { fallback: seatName('1765368000000-0', 4) }), { text: seatName('1765368000000-0', 4), kind: 'player' });
    assert.deepEqual(nameTagText(null, 0), { text: randomName('slot:0'), kind: 'player' });
    assert.deepEqual(nameTagText('   ', 7), { text: randomName('slot:7'), kind: 'player' });
    assert.match(nameTagText('', 5).text, /^[A-Z][a-z]+ [A-Z][a-z]+$/, 'a friendly name, never "Beaver 6" or an ID');
  });

  it('shorten past 12 characters (8 when compact), counting characters rather than code units, and drop hidden ones', () => {
    assert.equal(nameTagText('exactly12chr', 0).text, 'exactly12chr');
    assert.equal(nameTagText('thirteen_char', 0).text, 'thirteen_ch…');
    assert.equal([...nameTagText('TheVeryLongestNameHere', 0).text].length, NAME_MAX_CHARS);
    assert.equal(nameTagText('TheVeryLongestNameHere', 0, { size: 'compact' }).text, 'TheVery…');
    assert.equal([...nameTagText('TheVeryLongestNameHere', 0, { size: 'compact' }).text].length, COMPACT_MAX_CHARS);
    assert.equal(nameTagText('🦫🦫🦫🦫🦫🦫🦫🦫🦫🦫🦫🦫🦫', 0).text, `${'🦫'.repeat(11)}…`);
    assert.equal(nameTagText('lo\u0000g\u200bjam\u202e', 0).text, 'logjam');
    assert.equal(nameTagText('  log   jam  ', 0).text, 'log jam');
  });

  it('read on grass, water, sand and forest: text on the pill, and the pill or its edge against the ground', () => {
    const kinds = [
      { name: 'player', fill: TAG_STYLE.fill, edge: TAG_STYLE.edge, text: TAG_STYLE.text, min: 7 },
      { name: 'me', fill: TAG_STYLE.meFill, edge: TAG_STYLE.meEdge, text: TAG_STYLE.meText, min: 7 },
      { name: 'deleted', fill: TAG_STYLE.deletedFill, edge: TAG_STYLE.edge, text: TAG_STYLE.deletedText, min: 4.5 },
    ];
    for (const kind of kinds) {
      for (const ground of GROUNDS) {
        const pill = over(kind.fill, ground);
        assert.ok(contrast(kind.text, pill) >= kind.min, `${kind.name} text on ${ground}: ${contrast(kind.text, pill).toFixed(2)}`);
        assert.ok(Math.max(contrast(pill, ground), contrast(kind.edge, ground)) >= 3, `${kind.name} tag against ${ground}`);
      }
    }
  });

  it('lift overlapping tags apart, keep mine in place, and flag a cluster too tight to clear', () => {
    const tag = (x: number, y: number, me = false): TagBox => ({ x, y, width: 60, height: 18, me });
    const boxes = [tag(100, 100), tag(110, 104), tag(95, 98, true), tag(300, 100)];
    const lifts = stackTags(boxes, { maxLift: 100 });
    assert.equal(lifts[2]!.lift, 0, 'my tag never moves');
    assert.equal(lifts[3]!.lift, 0, 'a tag on its own stays');
    const rects = boxes.map((b, i) => ({ l: b.x - 30, r: b.x + 30, t: b.y - 18 - lifts[i]!.lift, b: b.y - lifts[i]!.lift }));
    for (let i = 0; i < rects.length; i += 1)
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!;
        const b = rects[j]!;
        assert.ok(!(a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t), `tags ${i} and ${j} no longer overlap`);
      }
    assert.ok(lifts.every((l) => l.lift >= 0 && !l.crowded));
    const tight = stackTags([tag(0, 0, true), tag(0, 0), tag(0, 0), tag(0, 0)], { maxLift: 30 });
    assert.equal(tight[3]!.crowded, true, 'the fourth of four stacked tags cannot clear 30 px');
    assert.ok(tight.every((l) => l.lift <= 30));
  });
});
