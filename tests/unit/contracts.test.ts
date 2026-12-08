import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  CONTRACT_VERSION,
  liveChannel,
  nextRoundStart,
  sampleDeadline,
  Compass,
  DIRECTIONS_V1,
  Keys,
  RULES,
  RULES_V1,
  canStartRanked,
  canonicalHash,
  canonicalJson,
  competitionState,
  computeContentHash,
  dailyNumber,
  dayKeyOf,
  dayStartMs,
  dayWindow,
  hashInputFrames,
  idleFrames,
  isoOf,
  parseIso,
  parseManifest,
  parsePostData,
  parseRunSubmission,
  postDataFor,
  receiptTiming,
  runWindow,
  sha256Hex,
  verificationDeadline,
  type DailyManifest,
} from '../../src/shared/contracts/index.ts';

const fixture = (): DailyManifest =>
  JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

describe('contract version', () => {
  it('is C7', () => assert.equal(CONTRACT_VERSION, 'C7'));
});

describe('canonical JSON and hashing', () => {
  it('sorts keys at every depth and drops undefined fields', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' }, u: undefined }), '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  });
  it('refuses non-integers so hashes never depend on float printing', () => {
    assert.throws(() => canonicalJson({ a: 1.5 }));
    assert.throws(() => canonicalJson({ a: Number.NaN }));
    assert.throws(() => canonicalJson(new Map()));
  });
  it('matches SHA-256 test vectors', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('hashes equal values equally regardless of key order', () => {
    assert.equal(canonicalHash({ a: 1, b: 2 }), canonicalHash({ b: 2, a: 1 }));
  });
});

describe('rules registry bb-rules-1', () => {
  const rules = RULES[RULES_V1];
  it('keeps the frozen tuning values', () => {
    assert.deepEqual(
      { ...rules, directions: rules.directions.length },
      {
        version: 'bb-rules-1',
        ticksPerSecond: 30,
        durationTicks: 1800,
        ticksPerSample: 3,
        inputSamples: 600,
        worldTiles: 24,
        tileSize: 1024,
        speedPerTick: 128,
        playerRadius: 287,
        pickupRadius: 717,
        bankRadius: 1126,
        bridgeActivation: 1024,
        carryLimit: 12,
        buildTicks: 15,
        minBridgeCost: 2,
        maxBridgeCost: 5,
        maxLogs: 96,
        maxBridges: 3,
        directionCount: 256,
        idleDirection: 256,
        directions: 256,
      }
    );
    assert.equal(rules.durationTicks, rules.inputSamples * rules.ticksPerSample);
  });
  it('commits a symmetric integer direction table with speed ~128', () => {
    assert.equal(DIRECTIONS_V1.length, 256);
    assert.deepEqual(DIRECTIONS_V1[Compass.E], [128, 0]);
    assert.deepEqual(DIRECTIONS_V1[Compass.S], [0, 128]);
    assert.deepEqual(DIRECTIONS_V1[Compass.W], [-128, 0]);
    assert.deepEqual(DIRECTIONS_V1[Compass.N], [0, -128]);
    assert.deepEqual(DIRECTIONS_V1[Compass.SE], [91, 91]);
    for (const [i, [dx, dy]] of DIRECTIONS_V1.entries()) {
      assert.ok(Number.isInteger(dx) && Number.isInteger(dy), `integer ${i}`);
      const length = Math.hypot(dx, dy);
      assert.ok(length > 127 && length < 129.5, `speed at ${i} is ${length}`);
      const [ox, oy] = DIRECTIONS_V1[(i + 128) % 256]!;
      assert.deepEqual([ox, oy], [0 - dx, 0 - dy], `opposite of ${i}`);
    }
  });
});

describe('UTC time rules', () => {
  const day = '2026-12-05';
  const start = dayStartMs(day);
  it('maps instants to UTC days with exact midnight boundaries', () => {
    assert.equal(dayKeyOf(start), day);
    assert.equal(dayKeyOf(start - 1), '2026-12-04');
    assert.equal(dayKeyOf(start + 86_400_000 - 1), day);
    assert.equal(isoOf(start), '2026-12-05T00:00:00.000Z');
    assert.equal(parseIso('2026-12-05T00:00:00.000Z'), start);
    assert.equal(parseIso('2026-12-05T00:00:00Z'), null);
    assert.equal(parseIso('2026-02-30T00:00:00.000Z'), null);
  });
  it('numbers days by calendar difference, so gaps never reuse a number', () => {
    assert.equal(dailyNumber('2026-12-04', '2026-12-04'), 1);
    assert.equal(dailyNumber('2026-12-04', '2026-12-10'), 7);
    assert.equal(dailyNumber('2026-12-30', '2027-01-02'), 4);
  });
  it('derives competition state from server time only', () => {
    const w = dayWindow(day);
    assert.equal(competitionState(w.opensAt - 1, w, false), 'SCHEDULED');
    assert.equal(competitionState(w.opensAt, w, false), 'OPEN');
    assert.equal(competitionState(w.closesAt - 1, w, false), 'OPEN');
    assert.equal(competitionState(w.closesAt, w, false), 'GRACE');
    assert.equal(competitionState(w.closesAt + 119_999, w, false), 'GRACE');
    assert.equal(competitionState(w.closesAt + 120_000, w, false), 'FINAL');
    assert.equal(competitionState(w.opensAt + 5, w, true), 'VOID');
  });
  it('allows a ranked start only if it starts before the close', () => {
    const w = dayWindow(day);
    assert.equal(canStartRanked(runWindow(w.closesAt - 3_001), w.closesAt), true);
    assert.equal(canStartRanked(runWindow(w.closesAt - 3_000), w.closesAt), false);
  });
  it('treats finishAt and submitBy as inclusive and bounds verification', () => {
    const run = runWindow(1_000_000);
    assert.deepEqual(run, { startAt: 1_003_000, finishAt: 1_063_000, submitBy: 1_078_000 });
    assert.equal(receiptTiming(run, run.finishAt - 1), 'TOO_EARLY');
    assert.equal(receiptTiming(run, run.finishAt), 'TIMELY');
    assert.equal(receiptTiming(run, run.submitBy), 'TIMELY');
    assert.equal(receiptTiming(run, run.submitBy + 1), 'EXPIRED');
    const w = dayWindow(day);
    assert.equal(verificationDeadline(w.closesAt + 70_000, w.finalizesAt), w.closesAt + 100_000);
    assert.equal(verificationDeadline(w.closesAt + 100_000, w.finalizesAt), w.finalizesAt);
  });
  it('keeps the latest possible submission inside the finalization boundary', () => {
    const w = dayWindow(day);
    const lastStart = runWindow(w.closesAt - 3_001);
    assert.ok(lastStart.submitBy - w.closesAt < 75_000);
    assert.ok(lastStart.submitBy < w.finalizesAt);
  });
});

describe('manifest schema', () => {
  it('accepts the committed M0 fixture and its hash', () => {
    const result = parseManifest(fixture());
    assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
    assert.equal(fixture().contentHash, computeContentHash(fixture()));
  });
  it('rejects any edit after hashing (D03)', () => {
    const edited = fixture();
    edited.bridges[0]!.cost = 2;
    const result = parseManifest(edited);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(!result.ok && result.errors), /contentHash/);
  });
  it('reports field-level errors (D04)', () => {
    const bad = fixture() as unknown as Record<string, unknown> & DailyManifest;
    bad.logs[1]!.id = bad.logs[0]!.id;
    bad.bridges[0]!.anchors = [bad.bridges[0]!.anchors[0]!];
    bad.playerStart = { positionX: -5, positionY: 99_999 };
    bad.world.tiles[3] = 9;
    bad.extra = true;
    const result = parseManifest(bad);
    assert.equal(result.ok, false);
    const paths = !result.ok ? result.errors.map((e) => e.path) : [];
    for (const path of ['logs[1].id', 'bridges[0].anchors', 'playerStart.positionX', 'playerStart.positionY', 'world.tiles[3]', 'extra']) {
      assert.ok(paths.includes(path), `expected an error at ${path}, got ${paths.join(', ')}`);
    }
  });
  it('requires opensAt/closesAt to be the exact UTC window of dayKey', () => {
    const bad = { ...fixture(), opensAt: '2026-12-04T00:00:01.000Z' };
    const result = parseManifest({ ...bad, contentHash: computeContentHash(bad) });
    assert.equal(result.ok, false);
  });
  it('keeps post data to exactly the five public reference fields', () => {
    const data = postDataFor(fixture());
    assert.deepEqual(Object.keys(data).sort(), ['challengeId', 'contentHash', 'dayKey', 'kind', 'rulesVersion']);
    assert.deepEqual(parsePostData(data), data);
    assert.equal(parsePostData({ ...data, score: 99 }), null);
    assert.equal(parsePostData({ ...data, kind: 'probe' }), null);
  });
});

describe('run submission validation', () => {
  const body = (frames: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ runId: 'abcdefghijklmnopqrstuvwx', contentHash: fixture().contentHash, rulesVersion: RULES_V1, frames, ...extra });
  it('accepts exactly 600 ordered samples', () => {
    const result = parseRunSubmission(body(idleFrames()));
    assert.equal(result.ok, true);
  });
  it('rejects missing, duplicate, out-of-order and invalid samples (R06)', () => {
    const frames = idleFrames();
    const cases: unknown[] = [
      frames.slice(0, 599),
      [...frames.slice(0, 599), { ...frames[598] }],
      frames.map((f, i) => (i === 10 ? { ...f, sample: 11 } : i === 11 ? { ...f, sample: 10 } : f)),
      frames.map((f, i) => (i === 3 ? { ...f, direction: 257 } : f)),
      frames.map((f, i) => (i === 3 ? { ...f, direction: 1.5 } : f)),
      frames.map((f, i) => (i === 3 ? { ...f, build: 1 } : f)),
      frames.map((f, i) => (i === 3 ? { ...f, score: 99 } : f)),
    ];
    for (const [i, bad] of cases.entries()) assert.equal(parseRunSubmission(body(bad)).ok, false, `case ${i}`);
  });
  it('rejects forged extra fields and oversized bodies (R05)', () => {
    assert.equal(parseRunSubmission(body(idleFrames(), { score: 999 })).ok, false);
    assert.equal(parseRunSubmission(body(idleFrames(), { userId: 't2_someone' })).ok, false);
    assert.equal(parseRunSubmission('x'.repeat(48 * 1024 + 1)).ok, false);
  });
  it('hashes transcripts canonically', () => {
    const frames = idleFrames();
    const reordered = frames.map(({ sample, direction, build }) => ({ build, direction, sample }));
    assert.equal(hashInputFrames(frames), hashInputFrames(reordered));
    assert.notEqual(hashInputFrames(frames), hashInputFrames(frames.map((f, i) => (i === 0 ? { ...f, build: true } : f))));
  });
});

describe('storage keys', () => {
  it('prefixes every key with the schema version', () => {
    assert.equal(Keys.best('2026-12-05', 't2_a'), 'bb:v1:best:2026-12-05:t2_a');
    assert.equal(Keys.leaderboard('2026-12-05'), 'bb:v1:lb:2026-12-05');
    assert.equal(Keys.buckets('2026-12-05'), 'bb:v1:buckets:2026-12-05');
    assert.equal(Keys.publish('2026-12-05'), 'bb:v1:publish:2026-12-05');
  });
});

describe('live contract helpers', () => {
  it('builds realtime channel names Devvit accepts (letters, digits, underscores only)', () => {
    for (const id of ['2026-12-05-1764892800000-0', 'a.b:c/d e', 'plain_id']) {
      assert.match(liveChannel(id), /^[a-zA-Z0-9_]+$/);
    }
    assert.notEqual(liveChannel('2026-12-05-1-0'), liveChannel('2026-12-05-1-1'));
  });
  it('schedules rounds on the minute after the join window and sample deadlines with grace', () => {
    assert.equal(nextRoundStart(Date.parse('2026-12-05T10:00:56.000Z')), Date.parse('2026-12-05T10:01:00.000Z'));
    assert.equal(nextRoundStart(Date.parse('2026-12-05T10:00:57.001Z')), Date.parse('2026-12-05T10:02:00.000Z'));
    assert.equal(sampleDeadline(1_000_000, 10), 1_000_000 + 1_000 + 2_000);
  });
});
