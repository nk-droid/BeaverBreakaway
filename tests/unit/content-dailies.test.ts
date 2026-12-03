import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  addDays,
  canonicalJson,
  computeContentHash,
  dailyNumber,
  parseManifest,
  withContentHash,
  type DailyManifest,
} from '../../src/shared/contracts/index.ts';
import {
  TEMPLATE_FAMILIES,
  materialize,
  parseTemplate,
  validateChallenge,
  type ChallengeTemplate,
} from '../../src/shared/challenges/index.ts';

/**
 * D02: the committed drafts are frozen bytes. These hashes change only when
 * a daily is deliberately regenerated before anyone approves it; after
 * approval or publication they must never change.
 */
const FROZEN: Readonly<Record<string, string>> = {
  '2026-12-05-mill-creek.json': '2c3529c5503be5b18a21b3be9ce7510ff95381cc944f04a8f2b70a5f8fdcb0e2',
  '2026-12-06-hearth-meadow.json': 'c764a888517e3f1d9b337d32f00a1ba8c325a3cd84955f86f8599ac852d1c94c',
  '2026-12-07-beaver-fork.json': 'ad7ce29e008c163033c759e638243f0c4564af4a99f685b14a98f25cb24b18dd',
  '2026-12-08-oxbow-bend.json': '533453a5fd60c3df1cf4c0a6bb1e383e1bde43fea93accf1ff4aa69b72113cac',
  '2026-12-09-far-grove.json': '743b95ed4fae23f33993174d4b6e5112530be74ecd51022176d252846ef38753',
  '2026-12-10-split-rock.json': '11dc06ddb2c6715c056f58beeb33067835837bb685cf3f7f2a4eb6a864a86a05',
  '2026-12-11-stepping-stones.json': 'f48fcabec3fab27f2d737091b79d6a09aab96c0e170ada11b8fe4f08d6c6f1f7',
};

const dailies = new URL('../../content/dailies/', import.meta.url);
const read = (name: string): unknown => JSON.parse(readFileSync(new URL(name, dailies), 'utf8')) as unknown;
const files = (): string[] => readdirSync(dailies).filter((name) => name.endsWith('.json')).sort();
const template = (id: string): ChallengeTemplate => {
  const parsed = parseTemplate(
    JSON.parse(readFileSync(new URL(`../../content/templates/${id}.json`, import.meta.url), 'utf8')) as unknown
  );
  assert.ok(parsed.ok);
  return parsed.value;
};

describe('D02 committed dailies are frozen', () => {
  it('holds exactly the pinned files', () => {
    assert.deepEqual(files(), Object.keys(FROZEN).sort());
  });

  it('every committed daily keeps its pinned hash, parses and passes content validation', () => {
    for (const [name, hash] of Object.entries(FROZEN)) {
      const input = read(name);
      const parsed = parseManifest(input);
      assert.ok(parsed.ok, `${name}: ${JSON.stringify(!parsed.ok && parsed.errors)}`);
      assert.equal(parsed.value.contentHash, hash, `${name} hash`);
      assert.equal(computeContentHash(parsed.value), hash);
      assert.equal(name, `${parsed.value.dayKey}-${parsed.value.templateId}.json`);
      const result = validateChallenge(input);
      assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.issues)}`);
    }
  });

  it('a later template edit makes a different manifest but leaves the committed one intact', () => {
    const committed = read('2026-12-05-mill-creek.json') as DailyManifest;
    const edited = { ...template('mill-creek'), templateVersion: 2 };
    edited.bridges = edited.bridges.map((bridge) => ({ ...bridge, cost: 3 }));
    const regenerated = materialize(edited, { dayKey: committed.dayKey, dailyNumber: committed.dailyNumber });
    assert.notEqual(regenerated.contentHash, committed.contentHash);
    assert.equal(regenerated.bridges[0]!.cost, 3);
    assert.equal(committed.bridges[0]!.cost, 2);
    assert.equal(validateChallenge(committed).ok, true);
    assert.equal(committed.contentHash, FROZEN['2026-12-05-mill-creek.json']);
  });

  it('a later generator version also gets a new hash; the committed bytes record the version that made them', () => {
    const committed = read('2026-12-09-far-grove.json') as DailyManifest;
    const { contentHash: _hash, ...body } = materialize(template('far-grove'), { dayKey: committed.dayKey, dailyNumber: committed.dailyNumber });
    const next = withContentHash({ ...body, generatorVersion: 'bb-template-2' });
    assert.notEqual(next.contentHash, committed.contentHash);
    assert.equal(committed.generatorVersion, 'bb-template-1');
  });

  it('today the templates still reproduce every committed draft exactly', () => {
    for (const name of Object.keys(FROZEN)) {
      const committed = read(name) as DailyManifest;
      const again = materialize(template(committed.templateId), { dayKey: committed.dayKey, dailyNumber: committed.dailyNumber });
      assert.equal(canonicalJson(again), canonicalJson(committed), name);
    }
  });
});

describe('the launch week batch', () => {
  it('fills 2026-12-05 to 2026-12-11 as dailies #1 to #7 from launch day 2026-12-05', () => {
    const manifests = files().map((name) => read(name) as DailyManifest);
    manifests.forEach((manifest, i) => {
      assert.equal(manifest.dayKey, addDays('2026-12-05', i));
      assert.equal(manifest.dailyNumber, dailyNumber('2026-12-05', manifest.dayKey));
      assert.equal(manifest.dailyNumber, i + 1);
      assert.equal(manifest.challengeId, `bb-${manifest.dayKey}-${manifest.templateId}`);
    });
    const families = new Set(manifests.map((manifest) => template(manifest.templateId).family));
    assert.equal(families.size, TEMPLATE_FAMILIES.length);
    for (let i = 1; i < manifests.length; i += 1) {
      assert.notEqual(template(manifests[i]!.templateId).family, template(manifests[i - 1]!.templateId).family, 'no family on consecutive days');
    }
  });

  it('D01: every load of a committed daily yields identical map, entities, costs and rules', () => {
    for (const name of files()) {
      const a = parseManifest(read(name));
      const b = parseManifest(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(read(name) as object).reverse()))) as unknown);
      assert.ok(a.ok && b.ok);
      for (const key of ['world', 'playerStart', 'lodge', 'logs', 'bridges', 'rulesVersion', 'durationTicks'] as const) {
        assert.deepEqual(b.value[key], a.value[key], `${name} ${key}`);
      }
      assert.equal(canonicalJson(a.value), canonicalJson(b.value));
    }
  });
});
