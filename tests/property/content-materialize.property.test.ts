import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { canonicalJson, dayKeyOf, dayWindow, isoOf, parseManifest } from '../../src/shared/contracts/index.ts';
import {
  materialize,
  parseTemplate,
  validateChallenge,
  type ChallengeTemplate,
} from '../../src/shared/challenges/index.ts';

const dir = new URL('../../content/templates/', import.meta.url);
const sources: string[] = readdirSync(dir)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => readFileSync(new URL(name, dir), 'utf8'));
const load = (text: string): ChallengeTemplate => {
  const parsed = parseTemplate(JSON.parse(text) as unknown);
  assert.ok(parsed.ok);
  return parsed.value;
};

// UTC days from 2026-01-01 to 2099-12-31.
const day = fc.integer({ min: 20_454, max: 47_481 }).map((n) => dayKeyOf(n * 86_400_000));
const number = fc.integer({ min: 1, max: 100_000 });
const which = fc.integer({ min: 0, max: sources.length - 1 });
const seed = fc.integer({ min: 0, max: 0xffffffff });

const reversedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversedKeys(v)]));
  }
  return value;
};

const glyphAt = (template: ChallengeTemplate, x: number, y: number): string => {
  const tx = Math.floor(x / 1024);
  const ty = Math.floor(y / 1024);
  return template.map[ty]![tx]!;
};

describe('materializer properties', () => {
  it('the same template and day always give the same bytes and hash, however the template was serialized', () => {
    fc.assert(
      fc.property(which, day, number, (i, dayKey, dailyNumber) => {
        const a = materialize(load(sources[i]!), { dayKey, dailyNumber });
        const b = materialize(load(JSON.stringify(reversedKeys(JSON.parse(sources[i]!)))), { dayKey, dailyNumber });
        assert.equal(canonicalJson(a), canonicalJson(b));
        assert.equal(a.contentHash, b.contentHash);
        const window = dayWindow(dayKey);
        assert.equal(a.opensAt, isoOf(window.opensAt));
        assert.equal(a.closesAt, isoOf(window.closesAt));
        assert.ok(parseManifest(JSON.parse(JSON.stringify(a))).ok);
      })
    );
  });

  it('the day changes only the day fields, never the map or entities', () => {
    fc.assert(
      fc.property(which, day, day, number, (i, d1, d2, n) => {
        const template = load(sources[i]!);
        const a = materialize(template, { dayKey: d1, dailyNumber: n });
        const b = materialize(template, { dayKey: d2, dailyNumber: n });
        for (const key of ['world', 'playerStart', 'lodge', 'logs', 'bridges'] as const) assert.deepEqual(a[key], b[key]);
        assert.equal(a.contentHash === b.contentHash, d1 === d2);
      })
    );
  });

  it('for any seed, every log lands on integer units inside the tile that holds its glyph', () => {
    fc.assert(
      fc.property(which, seed, (i, s) => {
        const template = { ...load(sources[i]!), seed: s };
        const a = materialize(template, { dayKey: '2026-12-05', dailyNumber: 1 });
        assert.equal(canonicalJson(a), canonicalJson(materialize(template, { dayKey: '2026-12-05', dailyNumber: 1 })));
        for (const log of a.logs) {
          assert.ok(Number.isSafeInteger(log.positionX) && Number.isSafeInteger(log.positionY));
          assert.ok('o234'.includes(glyphAt(template, log.positionX, log.positionY)), log.id);
        }
      })
    );
  });

  it('randomly placed log glyphs materialize deterministically and validate the same way twice', () => {
    const base = load(sources.find((text) => text.includes('"mill-creek"'))!);
    const grass: [number, number][] = [];
    base.map.forEach((row, y) => [...row].forEach((c, x) => c === '.' && grass.push([x, y])));
    const placement = fc.uniqueArray(fc.tuple(fc.integer({ min: 0, max: grass.length - 1 }), fc.constantFrom('o', '2', '3', '4')), {
      minLength: 0,
      maxLength: 12,
      selector: ([index]) => index,
    });
    fc.assert(
      fc.property(placement, seed, (cells, s) => {
        const rows = base.map.map((row) => [...row]);
        for (const [index, glyph] of cells) {
          const [x, y] = grass[index]!;
          rows[y]![x] = glyph;
        }
        const parsed = parseTemplate({ ...base, seed: s, map: rows.map((row) => row.join('')) });
        assert.ok(parsed.ok);
        const a = materialize(parsed.value, { dayKey: '2026-12-05', dailyNumber: 1 });
        const b = materialize(parsed.value, { dayKey: '2026-12-05', dailyNumber: 1 });
        assert.equal(a.contentHash, b.contentHash);
        const per: Record<string, number> = { o: 1, '2': 2, '3': 3, '4': 4 };
        assert.equal(a.logs.length, [...parsed.value.map.join('')].reduce((sum, c) => sum + (per[c] ?? 0), 0));
        const first = validateChallenge(a);
        const second = validateChallenge(JSON.parse(JSON.stringify(b)) as unknown);
        assert.deepEqual(first.issues, second.issues);
      }),
      { numRuns: 60 }
    );
  });
});
