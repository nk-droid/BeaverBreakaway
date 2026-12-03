import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { canonicalJson, computeContentHash, parseManifest, type DailyManifest } from '../../src/shared/contracts/index.ts';
import {
  GENERATOR_VERSION,
  LOG_JITTER,
  challengeIdFor,
  formatManifest,
  materialize,
  parseTemplate,
  type ChallengeTemplate,
} from '../../src/shared/challenges/index.ts';

const raw = (id: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../content/templates/${id}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;

const template = (id: string): ChallengeTemplate => {
  const parsed = parseTemplate(raw(id));
  assert.ok(parsed.ok);
  return parsed.value;
};

const withMap = (edit: (rows: string[]) => void, extra: Record<string, unknown> = {}): unknown => {
  const input = structuredClone(raw('mill-creek'));
  const rows = [...(input.map as string[])];
  edit(rows);
  return { ...input, map: rows, ...extra };
};

const setChar = (rows: string[], x: number, y: number, c: string): void => {
  rows[y] = rows[y]!.slice(0, x) + c + rows[y]!.slice(x + 1);
};

const errorPaths = (input: unknown): string[] => {
  const parsed = parseTemplate(input);
  assert.equal(parsed.ok, false);
  return parsed.ok ? [] : parsed.errors.map((error) => `${error.path}: ${error.message}`);
};

describe('template parsing', () => {
  it('names the row and column of an unknown map character', () => {
    assert.ok(errorPaths(withMap((rows) => setChar(rows, 7, 3, 'x'))).some((e) => e === 'map[3]: unknown character "x" at column 7'));
  });

  it('rejects short rows, a missing lodge and a second start', () => {
    assert.ok(errorPaths(withMap((rows) => void (rows[4] = rows[4]!.slice(1)))).some((e) => e.startsWith('map[4]: must be a string of 24')));
    assert.ok(errorPaths(withMap((rows) => setChar(rows, 5, 11, ':'))).some((e) => e.includes('exactly one H')));
    assert.ok(errorPaths(withMap((rows) => setChar(rows, 3, 3, '@'))).some((e) => e.includes('exactly one @ (player start), found 2')));
  });

  it('rejects bridge markers that are bent, missing or undeclared', () => {
    assert.ok(errorPaths(withMap((rows) => setChar(rows, 13, 12, 'A'))).some((e) => e.startsWith('bridges[0].marker: marker A must form one straight')));
    assert.ok(errorPaths(withMap((rows) => setChar(rows, 13, 5, 'B'))).some((e) => e === 'map: bridge marker B has no entry in bridges'));
    assert.ok(
      errorPaths(withMap(() => undefined, { bridges: [{ marker: 'C', id: 'bridge-c', cost: 2 }] })).some((e) =>
        e.includes('marker C does not appear in the map')
      )
    );
  });

  it('rejects out-of-range costs, bad IDs, long descriptions and unknown fields', () => {
    const errors = errorPaths(
      withMap(() => undefined, {
        bridges: [{ marker: 'A', id: 'Bridge Mill', cost: 6 }],
        description: 'x'.repeat(161),
        colour: 'green',
      })
    );
    assert.ok(errors.some((e) => e.startsWith('bridges[0].id:')));
    assert.ok(errors.some((e) => e === 'bridges[0].cost: must be an integer 2-5'));
    assert.ok(errors.some((e) => e.startsWith('description:')));
    assert.ok(errors.some((e) => e === 'colour: unknown field'));
  });
});

describe('materialization', () => {
  const mill = template('mill-creek');
  const manifest = materialize(mill, { dayKey: '2026-12-05', dailyNumber: 1 });

  it('fills the day, identity and version fields', () => {
    assert.equal(manifest.challengeId, challengeIdFor('2026-12-05', 'mill-creek'));
    assert.equal(manifest.challengeId, 'bb-2026-12-05-mill-creek');
    assert.equal(manifest.opensAt, '2026-12-05T00:00:00.000Z');
    assert.equal(manifest.closesAt, '2026-12-06T00:00:00.000Z');
    assert.equal(manifest.generatorVersion, GENERATOR_VERSION);
    assert.equal(manifest.templateVersion, mill.templateVersion);
    assert.equal(manifest.seed, mill.seed);
    assert.equal(manifest.lodge.bankRadius, 1126);
    assert.ok(parseManifest(JSON.parse(JSON.stringify(manifest))).ok);
  });

  it('resolves every position to integer world units inside its own tile', () => {
    const glyphs = mill.map.join('');
    for (const log of manifest.logs) {
      assert.ok(Number.isSafeInteger(log.positionX) && Number.isSafeInteger(log.positionY));
      const tile = Math.floor(log.positionY / 1024) * 24 + Math.floor(log.positionX / 1024);
      assert.ok('o234'.includes(glyphs[tile]!), `${log.id} sits on a log glyph`);
    }
    const singles = manifest.logs.filter((log) => {
      const tile = Math.floor(log.positionY / 1024) * 24 + Math.floor(log.positionX / 1024);
      return glyphs[tile] === 'o';
    });
    for (const log of singles) {
      assert.ok(Math.abs((log.positionX % 1024) - 512) <= LOG_JITTER);
      assert.ok(Math.abs((log.positionY % 1024) - 512) <= LOG_JITTER);
    }
  });

  it('numbers logs in map order and derives bridge cells and anchors from the marker run', () => {
    const per: Record<string, number> = { o: 1, '2': 2, '3': 3, '4': 4 };
    const count = [...mill.map.join('')].reduce((sum, c) => sum + (per[c] ?? 0), 0);
    assert.equal(manifest.logs.length, count);
    manifest.logs.forEach((log, i) => assert.equal(log.id, `log-${String(i + 1).padStart(2, '0')}`));
    assert.deepEqual(manifest.bridges, [
      {
        id: 'bridge-mill',
        cost: 2,
        cells: [11 * 24 + 13, 11 * 24 + 14],
        anchors: [
          { positionX: 12 * 1024 + 512, positionY: 11 * 1024 + 512 },
          { positionX: 15 * 1024 + 512, positionY: 11 * 1024 + 512 },
        ],
      },
    ]);
    assert.deepEqual(manifest.playerStart, { positionX: 5 * 1024 + 512, positionY: 13 * 1024 + 512 });
  });

  it('changes only the day fields when the same template is scheduled for another day', () => {
    const later = materialize(mill, { dayKey: '2027-01-09', dailyNumber: 36 });
    assert.notEqual(later.contentHash, manifest.contentHash);
    for (const key of ['world', 'playerStart', 'lodge', 'logs', 'bridges', 'title', 'description', 'seed'] as const) {
      assert.deepEqual(later[key], manifest[key], key);
    }
  });
});

describe('D01 one challenge, identical everywhere', () => {
  const shipped = JSON.stringify(materialize(template('mill-creek'), { dayKey: '2026-12-05', dailyNumber: 1 }));
  const daily = (): DailyManifest => JSON.parse(shipped) as DailyManifest;

  it('materializing twice gives byte-identical canonical JSON and hash', () => {
    const a = materialize(template('mill-creek'), { dayKey: '2026-12-05', dailyNumber: 1 });
    const b = materialize(template('mill-creek'), { dayKey: '2026-12-05', dailyNumber: 1 });
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(a.contentHash, b.contentHash);
  });

  it('every load of the same manifest JSON yields the same map, entities, costs and rules', () => {
    const first = parseManifest(daily());
    // A second device receives the same JSON with its keys in another order.
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(daily()).reverse()))) as unknown;
    const second = parseManifest(reordered);
    assert.ok(first.ok && second.ok);
    for (const key of ['world', 'playerStart', 'lodge', 'logs', 'bridges', 'rulesVersion', 'durationTicks'] as const) {
      assert.deepEqual(second.value[key], first.value[key], key);
    }
    assert.equal(computeContentHash(second.value), first.value.contentHash);
  });
});

describe('manifest formatting', () => {
  it('is cosmetic: the formatted text parses back to the same manifest and hash', () => {
    for (const id of ['mill-creek', 'stepping-stones']) {
      const manifest = materialize(template(id), { dayKey: '2026-12-11', dailyNumber: 7 });
      const text = formatManifest(manifest);
      const back = JSON.parse(text) as DailyManifest;
      assert.deepEqual(back, manifest);
      assert.equal(computeContentHash(back), manifest.contentHash);
      assert.ok(text.includes(`\n      ${manifest.world.tiles.slice(0, 24).join(', ')},\n`), 'one map row per line');
    }
  });
});
