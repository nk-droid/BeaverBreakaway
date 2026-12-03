import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { canonicalJson, parseManifest, withContentHash, type DailyManifest } from '../../src/shared/contracts/index.ts';
import { replayRun } from '../../src/shared/game/index.ts';
import {
  buildValidationReport,
  densestGrove,
  runAutopilot,
  simulateRouteDetails,
  simulateRoutes,
  strategiesFor,
  routeThumbnailSvg,
  verifyTranscript,
} from '../../src/shared/challenges/index.ts';

const dir = new URL('../../content/dailies/', import.meta.url);
const dailies = (): DailyManifest[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as DailyManifest);
const daily = (templateId: string): DailyManifest => dailies().find((m) => m.templateId === templateId)!;
const fixture = (): DailyManifest =>
  JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

describe('autopilot transcripts', () => {
  it('are exactly 600 valid samples that replay to the same summary', () => {
    const manifest = daily('mill-creek');
    for (const plan of strategiesFor(manifest)) {
      const run = runAutopilot(manifest, plan);
      assert.equal(run.frames.length, 600, plan.name);
      run.frames.forEach((frame, i) => {
        assert.equal(frame.sample, i);
        assert.ok(Number.isInteger(frame.direction) && frame.direction >= 0 && frame.direction <= 256);
        assert.equal(typeof frame.build, 'boolean');
      });
      const replay = replayRun(manifest, run.frames);
      assert.ok(replay.ok);
      assert.deepEqual(replay.summary, run.summary, plan.name);
      assert.equal(run.path.length, 601);
    }
  });

  it('pass check 9 (replay verification with every invariant on every tick) for every daily and the fixture', () => {
    for (const manifest of [...dailies(), fixture()]) {
      for (const route of simulateRouteDetails(manifest)) {
        assert.deepEqual(route.problems, [], `${manifest.templateId} ${route.result.strategy}`);
      }
    }
  });

  it('are deterministic: the same manifest gives the same strategies, transcripts and results', () => {
    const manifest = daily('stepping-stones');
    const a = simulateRouteDetails(manifest);
    const b = simulateRouteDetails(JSON.parse(JSON.stringify(manifest)) as DailyManifest);
    assert.equal(canonicalJson(a.map((r) => r.result)), canonicalJson(b.map((r) => r.result)));
    a.forEach((route, i) => assert.deepEqual(route.run.frames, b[i]!.run.frames));
  });

  it('build only where the plan says, and report the bridges each route opened', () => {
    const manifest = daily('split-rock');
    for (const route of simulateRouteDetails(manifest)) {
      const { plan, openBridges, skippedBridges } = route.run;
      for (const id of openBridges) assert.ok(plan.builds.includes(id), `${plan.name} opened ${id}`);
      assert.equal(route.result.bridgesBuilt, openBridges.length);
      assert.equal(openBridges.length + skippedBridges.length >= plan.builds.length, true);
      if (plan.builds.length === 0) assert.equal(route.result.spentLogs, 0);
    }
  });

  it('bank a first load within about five seconds on the introductory map', () => {
    const fastest = Math.min(...simulateRoutes(daily('mill-creek')).map((r) => r.firstDepositTick ?? Infinity));
    assert.ok(fastest <= 150, `${fastest} ticks`);
  });
});

describe('the strategy set', () => {
  it('always has the four baselines and a never-build variant', () => {
    for (const manifest of dailies()) {
      const names = strategiesFor(manifest).map((plan) => plan.name);
      for (const name of ['nearby-banking', 'nearest-bridge-first', 'densest-grove-first', 'capacity-trips']) {
        assert.ok(names.includes(name), `${manifest.templateId} lacks ${name}`);
      }
      assert.ok(names.includes('never-build') || strategiesFor(manifest).some((p) => p.builds.length === 0 && p.trips === 'rate'));
      assert.equal(new Set(names).size, names.length);
    }
  });

  it('times investments both ways for every bridge that can be built', () => {
    const plans = strategiesFor(daily('beaver-fork'));
    for (const id of ['bridge-west', 'bridge-east']) {
      assert.ok(plans.some((p) => p.builds.includes(id) && p.timing === 'first-chance'));
      assert.ok(plans.some((p) => p.builds.includes(id) && p.timing === 'after-first-deposit'));
    }
  });

  it('chains prerequisite bridges for a bridge reachable only across another', () => {
    const far = strategiesFor(daily('stepping-stones')).find((p) => p.name === 'bridge-far-first-chance')!;
    assert.deepEqual(far.builds, ['bridge-island', 'bridge-far']);
  });

  it('finds the densest grove among logs reachable with every bridge open', () => {
    const grove = densestGrove(daily('split-rock'))!;
    assert.ok(grove.members.length >= 10);
    const plan = strategiesFor(daily('split-rock')).find((p) => p.name === 'densest-grove-first')!;
    assert.deepEqual(plan.builds, ['bridge-east']);
  });
});

describe('a deliberately broken map', () => {
  // Split Rock with its east bridge's north anchor walled in by rocks.
  const broken = (): DailyManifest => {
    const { contentHash: _hash, ...body } = structuredClone(daily('split-rock'));
    for (const [x, y] of [[17, 9], [19, 9], [18, 8]] as const) body.world.tiles[y * 24 + x] = 4;
    return withContentHash(body);
  };

  it('still parses, fails validation, and shows the dead bridge in the route results', () => {
    const manifest = broken();
    assert.ok(parseManifest(manifest).ok);
    const report = buildValidationReport(manifest, '2026-12-03T12:00:00.000Z');
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((i) => i.path === 'bridges[1]' && /bridge-east can never be built/.test(i.message)));
    assert.ok(report.issues.some((i) => i.path === 'bridges[1]' && i.severity === 'warning' && /managed to build it/.test(i.message)));
    const east = report.routes.find((r) => r.strategy === 'bridge-east-first-chance')!;
    assert.equal(east.bridgesBuilt, 0);
    assert.ok(east.unreachableLogs >= 43);
    assert.ok(report.routes.every((r) => r.bridgesBuilt === 0 || r.unreachableLogs >= 43));
  });

  it('catches a tampered transcript in check 9', () => {
    const manifest = daily('mill-creek');
    const run = runAutopilot(manifest, strategiesFor(manifest)[0]!);
    const shifted = run.frames.map((frame, i) => (i === 10 ? { ...frame, direction: (frame.direction + 128) % 256 } : frame));
    assert.ok(verifyTranscript(manifest, shifted, run.summary).length > 0);
    assert.match(verifyTranscript(manifest, run.frames.slice(1), run.summary)[0]!, /rejected/);
  });
});

describe('validation reports', () => {
  it('carry the exact content hash and the caller-supplied time, and reproduce exactly', () => {
    const manifest = daily('oxbow-bend');
    const a = buildValidationReport(manifest, '2026-12-03T12:00:00.000Z');
    const b = buildValidationReport(JSON.parse(JSON.stringify(manifest)) as unknown, '2026-12-03T12:00:00.000Z');
    assert.equal(a.contentHash, manifest.contentHash);
    assert.equal(a.generatedAt, '2026-12-03T12:00:00.000Z');
    assert.equal(a.ok, true);
    assert.deepEqual(a, b);
  });

  it('report unparseable input without simulating', () => {
    const report = buildValidationReport({ title: 'nope' }, '2026-12-03T12:00:00.000Z');
    assert.equal(report.ok, false);
    assert.deepEqual(report.routes, []);
    assert.ok(report.issues.length > 0);
  });

  it('can verify invariants every sample instead of every tick for a cheaper server call', () => {
    const manifest = daily('far-grove');
    assert.deepEqual(
      simulateRoutes(manifest, { invariantStride: 3 }),
      simulateRoutes(manifest)
    );
  });
});

describe('route thumbnails', () => {
  it('draw the same SVG for the same route, with a title and the route line', () => {
    const manifest = daily('mill-creek');
    const run = runAutopilot(manifest, strategiesFor(manifest)[1]!);
    const svg = routeThumbnailSvg(manifest, run, 'Mill Creek: nearest-bridge-first');
    assert.equal(svg, routeThumbnailSvg(manifest, run, 'Mill Creek: nearest-bridge-first'));
    assert.match(svg, /^<svg [^>]*viewBox="0 0 240 240"/);
    assert.match(svg, /<title id="t">Mill Creek: nearest-bridge-first<\/title>/);
    assert.equal((svg.match(/<polyline /g) ?? []).length, 2);
    assert.ok(svg.includes('fill="#9a6a3c"'), 'the built bridge is drawn solid');
  });
});
