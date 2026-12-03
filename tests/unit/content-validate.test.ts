import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  computeContentHash,
  parseManifest,
  withContentHash,
  type DailyManifest,
  type ManifestBody,
} from '../../src/shared/contracts/index.ts';
import {
  materialize,
  parseTemplate,
  validateChallenge,
  type ChallengeTemplate,
  type ChallengeValidation,
} from '../../src/shared/challenges/index.ts';

const fixture = (): DailyManifest =>
  JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

const centre = (x: number, y: number): { positionX: number; positionY: number } => ({
  positionX: x * 1024 + 512,
  positionY: y * 1024 + 512,
});

/** Edits a copy of the M0 fixture and re-hashes it, so only the edit is under test. */
const edited = (edit: (body: ManifestBody) => void): DailyManifest => {
  const { contentHash: _hash, ...body } = structuredClone(fixture());
  edit(body);
  return withContentHash(body);
};

const errorsAt = (result: ChallengeValidation, path: string): string[] =>
  result.issues.filter((issue) => issue.severity === 'error' && issue.path === path).map((issue) => issue.message);

const assertError = (result: ChallengeValidation, path: string, pattern: RegExp): void => {
  assert.equal(result.ok, false, 'expected the manifest to be rejected');
  const messages = errorsAt(result, path);
  assert.ok(
    messages.some((message) => pattern.test(message)),
    `expected an error at ${path} matching ${pattern}; got ${JSON.stringify(result.issues)}`
  );
};

/**
 * A 24x24 map split by a river with no way round: west bank has the lodge
 * and `westLogs` logs, the east bank 10 logs behind a bridge of `cost`.
 */
const splitTemplate = (westLogs: number, cost: number): ChallengeTemplate => {
  const rows: string[] = [];
  for (let y = 0; y < 24; y += 1) {
    const row: string[] = Array.from({ length: 24 }, (_, x) => (x === 0 || y === 0 || x === 23 || y === 23 ? 'T' : '.'));
    if (y > 0 && y < 23) row[12] = y === 10 ? 'A' : '~';
    if (y === 10) row[5] = 'H';
    if (y === 13) row[5] = '@';
    if (y === 5) for (let i = 0; i < westLogs; i += 1) row[2 + i] = 'o';
    if (y === 4 || y === 16) for (let x = 15; x < 20; x += 1) row[x] = 'o';
    rows.push(row.join(''));
  }
  const parsed = parseTemplate({
    templateId: 'test-split',
    templateVersion: 1,
    family: 'the-far-grove',
    title: 'Split',
    description: 'Test map.',
    intent: 'Test map.',
    rulesVersion: 'bb-rules-1',
    seed: 7,
    map: rows,
    bridges: [{ marker: 'A', id: 'bridge-split', cost }],
  });
  assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.errors));
  return parsed.value;
};

describe('content validation of the M0 fixture', () => {
  it('accepts the frozen fixture with no issues', () => {
    const result = validateChallenge(fixture());
    assert.deepEqual(result.issues, []);
    assert.equal(result.ok, true);
    assert.equal(result.analysis?.freeLogs, 27);
    assert.equal(result.analysis?.bridges[0]?.fundable, true);
  });
});

describe('D04 field-level errors', () => {
  it('reports a missing anchor at the bridge anchors field', () => {
    const result = validateChallenge(edited((m) => void m.bridges[0]!.anchors.pop()));
    assertError(result, 'bridges[0].anchors', /exactly two anchors/);
  });

  it('reports an anchor in the river at that anchor', () => {
    const result = validateChallenge(edited((m) => void (m.bridges[0]!.anchors[1] = centre(12, 4))));
    assertError(result, 'bridges[0].anchors[1]', /\(12,4\) is water, not walkable land/);
  });

  it('reports an anchor away from its bridge', () => {
    const result = validateChallenge(edited((m) => void (m.bridges[0]!.anchors[0] = centre(8, 8))));
    assertError(result, 'bridges[0].anchors[0]', /not next to any of its cells/);
  });

  it('reports duplicate log IDs and a log sharing a bridge ID', () => {
    const result = validateChallenge(
      edited((m) => {
        m.logs[3]!.id = m.logs[0]!.id;
        m.logs[4]!.id = 'bridge-mid';
      })
    );
    assertError(result, 'logs[3].id', /duplicate ID log-01/);
    assertError(result, 'bridges[0].id', /duplicate ID bridge-mid/);
  });

  it('reports a bridge activation zone overlapping the deposit zone', () => {
    // Lodge two tiles from the west anchor (10,8): 2,048 units <= 1,024 + 1,126.
    const result = validateChallenge(edited((m) => void Object.assign(m.lodge, centre(8, 8))));
    assertError(result, 'bridges[0].anchors[0]', /activation zone overlaps the lodge's deposit zone/);
  });

  it('reports a pickup zone overlapping the deposit zone at the exact threshold', () => {
    const lodge = fixture().lodge;
    const limit = 717 + 1126;
    const at = (dx: number): ChallengeValidation =>
      validateChallenge(edited((m) => void Object.assign(m.logs[0]!, { positionX: lodge.positionX + dx, positionY: lodge.positionY })));
    assertError(at(limit), 'logs[0]', /within pickup reach of the lodge's deposit zone/);
    assert.deepEqual(errorsAt(at(limit + 1), 'logs[0]'), []);
  });

  it('reports invalid coordinates at the coordinate field', () => {
    const outside = validateChallenge(edited((m) => void (m.logs[2]!.positionX = 24 * 1024)));
    assertError(outside, 'logs[2].positionX', /integer 0-24575/);
    // A fraction cannot even be hashed, so it arrives with a stale hash.
    const raw = fixture();
    raw.playerStart.positionY = 512.5;
    assertError(validateChallenge(raw), 'playerStart.positionY', /integer/);
    const negative = validateChallenge(edited((m) => void (m.bridges[0]!.anchors[0]!.positionX = -1)));
    assertError(negative, 'bridges[0].anchors[0].positionX', /integer/);
  });

  it('reports logs on water or scenery', () => {
    const result = validateChallenge(edited((m) => void Object.assign(m.logs[5]!, centre(11, 3))));
    assertError(result, 'logs[5]', /log-06 at \(11,3\) lies on water/);
  });

  it('reports bridge cells that are not water, overlap, or touch the lodge', () => {
    const land = validateChallenge(edited((m) => void m.bridges[0]!.cells.push(8 * 24 + 13)));
    assertError(land, 'bridges[0].cells[2]', /\(13,8\) is grass, not water/);
    const overlap = validateChallenge(
      edited((m) => {
        m.bridges.push({ id: 'bridge-two', cost: 2, cells: [8 * 24 + 12], anchors: [centre(13, 8), centre(10, 8)] });
      })
    );
    assertError(overlap, 'bridges[1].cells[0]', /already belongs to bridge-mid/);
  });

  it('reports a bridge whose anchors are on the same bank', () => {
    // The river ends at row 17: (10,17) and (11,18) are two land steps apart.
    const result = validateChallenge(
      edited((m) => {
        m.bridges[0] = { id: 'bridge-mid', cost: 3, cells: [17 * 24 + 11], anchors: [centre(10, 17), centre(11, 18)] };
      })
    );
    assertError(result, 'bridges[0].anchors', /are on the same bank: walking round takes 2 steps, crossing 2/);
  });

  it('reports a start inside a tree, off the world, or cut off from the lodge', () => {
    assertError(validateChallenge(edited((m) => void (m.playerStart = centre(2, 2)))), 'playerStart', /overlaps tree at \(2,2\)/);
    assertError(validateChallenge(edited((m) => void (m.playerStart = { positionX: 100, positionY: 5000 }))), 'playerStart', /leaves the world/);
    const islanded = validateChallenge(
      edited((m) => {
        for (const [x, y] of [[4, 11], [6, 11], [5, 10], [5, 12]] as const) m.world.tiles[y * 24 + x] = 4;
      })
    );
    assertError(islanded, 'playerStart', /no walkable route to the lodge/);
  });

  it('reports entities in the outer tile ring', () => {
    const result = validateChallenge(
      edited((m) => {
        m.world.tiles[5 * 24 + 23] = 0;
        Object.assign(m.logs[0]!, centre(23, 5));
      })
    );
    assertError(result, 'logs[0]', /outer tile ring/);
  });

  it('reports a manifest over the payload limit', () => {
    assertError(validateChallenge(fixture(), { maxBytes: 1000 }), '', /the limit is 1000/);
  });

  it('reports logs that can never be reached', () => {
    const result = validateChallenge(
      edited((m) => {
        for (const [x, y] of [[2, 13], [3, 14], [2, 15], [1, 14]] as const) m.world.tiles[y * 24 + x] = 4;
      })
    );
    assertError(result, 'logs', /1 logs can never be reached.*log-06/);
  });
});

describe('D05 softlock', () => {
  it('rejects a map whose only bridge costs more than the logs before it', () => {
    const manifest = materialize(splitTemplate(2, 3), { dayKey: '2026-12-05', dailyNumber: 1 });
    assert.ok(parseManifest(manifest).ok, 'structurally valid');
    const result = validateChallenge(manifest);
    assertError(result, 'bridges', /softlock: 2 logs can be collected before building, but the cheapest reachable bridge costs 3/);
    assertError(result, 'bridges[0]', /bridge-split can never be built: it costs 3 but at most 2 logs/);
    assertError(result, 'logs', /10 logs are resource-locked/);
  });

  it('rejects a map with nothing to collect before building', () => {
    const result = validateChallenge(materialize(splitTemplate(0, 2), { dayKey: '2026-12-05', dailyNumber: 1 }));
    assertError(result, 'logs', /no log can be reached without building/);
    assertError(result, 'bridges', /softlock/);
  });

  it('accepts the same map once the bridge is affordable', () => {
    const result = validateChallenge(materialize(splitTemplate(3, 3), { dayKey: '2026-12-05', dailyNumber: 1 }));
    assert.deepEqual(result.issues, []);
    assert.equal(result.analysis?.freeLogs, 3);
    assert.equal(result.analysis?.reachableLogs, 13);
    assert.deepEqual(result.analysis?.bridges[0], {
      id: 'bridge-split',
      cost: 3,
      reachableBeforeBuilding: true,
      fundable: true,
      wayRoundTiles: null,
      crossingTiles: 2,
      logsUnlocked: 10,
      logsOpenedAlone: 10,
    });
  });
});

describe('D03 edits after hashing', () => {
  it('an edited manifest no longer matches its hash, and re-hashing gives a new identity', () => {
    const original = fixture();
    const tampered = structuredClone(original);
    tampered.bridges[0]!.cost = 2;
    const result = validateChallenge(tampered);
    assertError(result, 'contentHash', /does not match content/);
    assert.notEqual(computeContentHash(tampered), original.contentHash);
  });

  it('a cosmetic text edit also changes the hash, so approval never carries over', () => {
    const renamed = edited((m) => void (m.title = 'The Shortcut, revised'));
    assert.equal(validateChallenge(renamed).ok, true);
    assert.notEqual(renamed.contentHash, fixture().contentHash);
  });
});
