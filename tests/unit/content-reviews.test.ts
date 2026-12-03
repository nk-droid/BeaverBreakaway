import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { ValidationReport } from '../../src/shared/contracts/api.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import {
  assembleReport,
  investmentOf,
  routeThumbnailSvg,
  simulateRouteDetails,
  validateChallenge,
  type InvestmentKind,
  type SimulatedRoute,
} from '../../src/shared/challenges/index.ts';

const repo = (path: string): URL => new URL(`../../${path}`, import.meta.url);
const manifests = (dir: string): DailyManifest[] =>
  readdirSync(repo(dir))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(repo(`${dir}/${name}`), 'utf8')) as DailyManifest);

type Simulated = { manifest: DailyManifest; routes: SimulatedRoute[] };
const simulated: Simulated[] = [...manifests('content/dailies'), ...manifests('content/fixtures')].map((manifest) => ({
  manifest,
  routes: simulateRouteDetails(manifest),
}));
const launch = simulated.filter(({ manifest }) => !manifest.challengeId.startsWith('bb-fixture'));

const best = (routes: readonly SimulatedRoute[]): SimulatedRoute =>
  routes.reduce((a, b) => (b.result.score > a.result.score ? b : a));
const bestOfKind = (routes: readonly SimulatedRoute[], kind: InvestmentKind): number =>
  Math.max(-1, ...routes.filter((route) => investmentOf(route.run.plan) === kind).map((route) => route.result.score));

describe('committed reviews', () => {
  it('exist for every daily and fixture and reproduce exactly from the manifest', () => {
    for (const { manifest, routes } of simulated) {
      const name = `content/reviews/${manifest.dayKey}-${manifest.templateId}`;
      assert.ok(existsSync(repo(`${name}.json`)), `${name}.json is missing; run npm run simulate:content`);
      const committed = JSON.parse(readFileSync(repo(`${name}.json`), 'utf8')) as ValidationReport;
      const fresh = assembleReport(validateChallenge(manifest), routes, committed.generatedAt);
      assert.deepEqual(committed, fresh, `${name}.json is stale; run npm run simulate:content`);
      assert.equal(committed.contentHash, manifest.contentHash);
      const top = best(routes);
      const svg = readFileSync(repo(`${name}.svg`), 'utf8');
      assert.equal(svg, routeThumbnailSvg(manifest, top.run, `${manifest.title}: ${top.result.strategy}, ${top.result.score} logs banked in 60 s`));
    }
  });

  it('show every daily valid, verified (check 9) and free of softlocks', () => {
    for (const { manifest, routes } of simulated) {
      const report = assembleReport(validateChallenge(manifest), routes, 'x');
      assert.equal(report.ok, true, `${manifest.templateId}: ${JSON.stringify(report.issues)}`);
      for (const route of routes) assert.deepEqual(route.problems, [], `${manifest.templateId} ${route.result.strategy}`);
      assert.ok(Math.max(...routes.map((route) => route.result.score)) > 0);
    }
  });
});

describe('launch week balance (GAMEPLAY "Gameplay validation gate", ACCEPTANCE daily cases)', () => {
  it('has seven launch days', () => assert.equal(launch.length, 7));

  it('banks a first load within about five seconds on the introductory map', () => {
    const intro = launch[0]!;
    const fastest = Math.min(...intro.routes.map((route) => route.result.firstDepositTick ?? Infinity));
    assert.ok(fastest <= 150, `${intro.manifest.title}: ${fastest} ticks`);
  });

  it('never makes "build at the first chance" or "never build" the strongest choice on every day', () => {
    const firstWins = launch.filter(({ routes }) => bestOfKind(routes, 'builds-first') >= best(routes).result.score);
    const neverWins = launch.filter(({ routes }) => bestOfKind(routes, 'never-builds') >= best(routes).result.score);
    assert.ok(firstWins.length < launch.length, 'building at the first chance is best everywhere');
    assert.ok(neverWins.length < launch.length, 'never building is best everywhere');
    assert.ok(neverWins.length >= 1, 'some day should reward not building');
  });

  it('has at least three days whose best tested decision differs noticeably', () => {
    // A decision is whether the best tested route builds, and which bridges
    // it opens. At least three different decisions must win across the week,
    // and at least one day must clearly (by two logs or more) reward not
    // building while another clearly rewards building.
    const decisions = new Set(
      launch.map(({ routes }) => {
        const top = best(routes);
        return `${investmentOf(top.run.plan) === 'never-builds' ? 'never' : 'build'}:${[...top.run.openBridges].sort().join('+')}`;
      })
    );
    assert.ok(decisions.size >= 3, [...decisions].join(' | '));
    const clearNever = launch.some(({ routes }) => bestOfKind(routes, 'never-builds') - Math.max(bestOfKind(routes, 'builds-first'), bestOfKind(routes, 'builds-after-deposit')) >= 2);
    const clearBuild = launch.some(({ routes }) => Math.max(bestOfKind(routes, 'builds-first'), bestOfKind(routes, 'builds-after-deposit')) - bestOfKind(routes, 'never-builds') >= 2);
    assert.ok(clearNever && clearBuild);
  });
});
