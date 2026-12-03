/**
 * simulate-routes: plays the baseline strategies through the real engine
 * for every daily and fixture, verifies each transcript (check 9) and writes
 * the review material.
 *
 *   npm run simulate:content                  # every file in content/dailies and content/fixtures
 *   npm run simulate:content -- --check       # write nothing; exit 1 if any output would change
 *   npm run simulate:content -- --generated-at 2026-12-04T09:00:00.000Z
 *   npm run simulate:content -- path/to.json  # specific manifests (reviews only, no docs)
 *
 * Outputs:
 *   content/reviews/<dayKey>-<templateId>.json  the ValidationReport (exact contentHash)
 *   content/reviews/<dayKey>-<templateId>.svg   the best tested route over its map
 *   docs/content-review.md                     the balance report for the whole set
 *
 * A review keeps its previous generatedAt when nothing else changed, so
 * rerunning on unchanged content rewrites identical bytes. Strategies are
 * heuristic samples of the design space, not optimal play. Exits 1 if any
 * manifest fails validation or a transcript fails verification.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ValidationReport } from '../src/shared/contracts/api.ts';
import { canonicalJson } from '../src/shared/contracts/canonical.ts';
import type { DailyManifest } from '../src/shared/contracts/manifest.ts';
import { RULES } from '../src/shared/contracts/rules.ts';
import { isoOf, parseIso } from '../src/shared/contracts/time.ts';
import {
  assembleReport,
  investmentOf,
  simulateRouteDetails,
  type InvestmentKind,
  type SimulatedRoute,
} from '../src/shared/challenges/routes.ts';
import { routeThumbnailSvg } from '../src/shared/challenges/thumbnail.ts';
import { parseTemplate } from '../src/shared/challenges/template.ts';
import { validateChallenge } from '../src/shared/challenges/validate.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const reviewsDir = join(root, 'content/reviews');
const docPath = join(root, 'docs/content-review.md');

const argv = process.argv.slice(2);
let check = false;
let generatedAtOverride: string | null = null;
const named: string[] = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]!;
  if (arg === '--check') check = true;
  else if (arg === '--generated-at') {
    generatedAtOverride = argv[++i] ?? '';
    if (parseIso(generatedAtOverride) === null) {
      console.error(`--generated-at needs an instant like 2026-12-04T09:00:00.000Z`);
      process.exit(1);
    }
  } else named.push(arg);
}
const listJson = (dir: string): string[] => {
  try {
    return readdirSync(join(root, dir))
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => join(root, dir, name));
  } catch {
    return [];
  }
};
const dailyFiles = named.length > 0 ? [] : listJson('content/dailies');
const fixtureFiles = named.length > 0 ? [] : listJson('content/fixtures');
const files = named.length > 0 ? named.map((file) => (file.startsWith('/') ? file : join(root, file))) : [...dailyFiles, ...fixtureFiles];

type Entry = {
  file: string;
  manifest: DailyManifest;
  family: string;
  routes: SimulatedRoute[];
  report: ValidationReport;
  best: SimulatedRoute;
  isFixture: boolean;
};

const familyName: Record<string, string> = {
  'the-shortcut': 'The Shortcut',
  'fork-in-the-river': 'Fork in the River',
  'close-to-home': 'Close to Home',
  'the-far-grove': 'The Far Grove',
  'long-way-round': 'Long Way Round',
};
const familyOf = (templateId: string): string => {
  const path = join(root, 'content/templates', `${templateId}.json`);
  if (!existsSync(path)) return 'fixture';
  const parsed = parseTemplate(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  return parsed.ok ? (familyName[parsed.value.family] ?? parsed.value.family) : 'unknown';
};

let failures = 0;
let stale = 0;
const entries: Entry[] = [];
const write = (path: string, text: string): void => {
  const old = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (old === text) return;
  if (check) {
    stale += 1;
    console.log(`STALE ${relative(root, path)}`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  console.log(`wrote ${relative(root, path)}`);
};

for (const file of files) {
  const input = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const validation = validateChallenge(input);
  if (!validation.manifest) {
    failures += 1;
    console.log(`FAIL ${relative(root, file)}: does not parse`);
    for (const issue of validation.issues) console.log(`     ${issue.path}: ${issue.message}`);
    continue;
  }
  const manifest = validation.manifest;
  const routes = simulateRouteDetails(manifest);
  const name = `${manifest.dayKey}-${manifest.templateId}`;
  const reviewPath = join(reviewsDir, `${name}.json`);

  // Keep the earlier generatedAt when the review is otherwise unchanged.
  let generatedAt = generatedAtOverride ?? isoOf(Date.now());
  const draft = assembleReport(validation, routes, generatedAt);
  if (!generatedAtOverride && existsSync(reviewPath)) {
    const previous = JSON.parse(readFileSync(reviewPath, 'utf8')) as ValidationReport;
    if (canonicalJson({ ...previous, generatedAt: '' }) === canonicalJson({ ...draft, generatedAt: '' })) {
      generatedAt = previous.generatedAt;
    }
  }
  const report = { ...draft, generatedAt };
  const best = routes.reduce((a, b) => (b.result.score > a.result.score ? b : a));
  const rate = RULES[manifest.rulesVersion].ticksPerSecond;
  write(reviewPath, `${JSON.stringify(report, null, 2)}\n`);
  write(
    join(reviewsDir, `${name}.svg`),
    routeThumbnailSvg(manifest, best.run, `${manifest.title}: ${best.result.strategy}, ${best.result.score} logs banked in ${Math.round(RULES[manifest.rulesVersion].durationTicks / rate)} s`)
  );
  if (!report.ok) failures += 1;
  console.log(
    `${report.ok ? 'ok  ' : 'FAIL'} ${relative(root, file)} ${manifest.contentHash.slice(0, 12)}: best ${best.result.strategy} ${best.result.score}; ${routes.length} routes verified ${routes.filter((r) => r.problems.length === 0).length}/${routes.length}`
  );
  for (const issue of report.issues) console.log(`     ${issue.severity} ${issue.path || '(manifest)'}: ${issue.message}`);
  entries.push({ file, manifest, family: familyOf(manifest.templateId), routes, report, best, isFixture: fixtureFiles.includes(file) });
}

// ---------------------------------------------------------------- the balance report

const KIND_LABEL: Record<InvestmentKind, string> = {
  'never-builds': 'never builds',
  'builds-first': 'builds at first chance',
  'builds-after-deposit': 'builds after a deposit',
};
const seconds = (ticks: number | null, manifest: DailyManifest): string =>
  ticks === null ? 'none' : `${(ticks / RULES[manifest.rulesVersion].ticksPerSecond).toFixed(1)} s`;
const bestOfKind = (routes: readonly SimulatedRoute[], kind: InvestmentKind): SimulatedRoute | null =>
  routes.filter((route) => investmentOf(route.run.plan) === kind).reduce<SimulatedRoute | null>((a, b) => (a === null || b.result.score > a.result.score ? b : a), null);
const scoreOf = (route: SimulatedRoute | null): string => (route === null ? 'n/a' : String(route.result.score));
const winningKinds = (routes: readonly SimulatedRoute[]): InvestmentKind[] => {
  const top = Math.max(...routes.map((route) => route.result.score));
  return (['never-builds', 'builds-first', 'builds-after-deposit'] as const).filter((kind) => bestOfKind(routes, kind)?.result.score === top);
};
const describeBest = (route: SimulatedRoute): string => {
  const built = route.run.openBridges.length === 0 ? 'no bridge' : route.run.openBridges.join(' + ');
  return `${route.result.strategy} (${KIND_LABEL[investmentOf(route.run.plan)]}; ${built})`;
};

const dailiesOnly = entries.filter((entry) => !entry.isFixture);
const lines: string[] = [];
const push = (...text: string[]): void => {
  lines.push(...text);
};
push(
  '# Content review: route simulation and balance',
  '',
  '_Generated by `npm run simulate:content` from `content/dailies` and `content/fixtures`; do not edit by hand._',
  '',
  'Each map is played by a fixed set of strategies: four baselines from the spec (nearby banking, nearest bridge first, densest grove first, conservative capacity-sized trips) plus targeted variants (never build, each bridge at first chance or after a first deposit, every bridge). A deterministic autopilot drives the real bb-rules-1 engine sample by sample, and every transcript passes full replay verification with all engine invariants checked on every tick (content validation check 9).',
  '',
  '**These are heuristic samples, not optimal results.** The autopilot plans greedily on the tile grid; a skilled player can beat every score below, and a strategy that looks weak here may be strong when played well. Use the numbers to compare investment decisions, not as targets or medal thresholds.',
  ''
);

if (dailiesOnly.length > 0) {
  push('## The set at a glance', '');
  push('| # | Day | Map | Family | Best tested strategy | Score | Best never-build | Best build at first chance | Best build after a deposit |');
  push('|---:|---|---|---|---|---:|---:|---:|---:|');
  for (const entry of dailiesOnly) {
    const { manifest, routes, best } = entry;
    push(
      `| ${manifest.dailyNumber} | ${manifest.dayKey} | ${manifest.title} | ${entry.family} | ${describeBest(best)} | ${best.result.score} | ${scoreOf(bestOfKind(routes, 'never-builds'))} | ${scoreOf(bestOfKind(routes, 'builds-first'))} | ${scoreOf(bestOfKind(routes, 'builds-after-deposit'))} |`
    );
  }
  push('');

  const wins = (kind: InvestmentKind): Entry[] => dailiesOnly.filter((entry) => winningKinds(entry.routes).includes(kind));
  const names = (list: readonly Entry[]): string => (list.length === 0 ? 'none' : list.map((entry) => entry.manifest.title).join(', '));
  const neverAll = wins('never-builds').length === dailiesOnly.length;
  const firstAll = wins('builds-first').length === dailiesOnly.length;
  const distinct = new Set(dailiesOnly.map((entry) => `${investmentOf(entry.best.run.plan)}:${entry.best.run.openBridges.join('+')}`));
  const intro = dailiesOnly[0]!;
  const fastest = intro.routes.reduce((a, b) => ((b.result.firstDepositTick ?? Infinity) < (a.result.firstDepositTick ?? Infinity) ? b : a));
  push(
    '## Investment timing across the set',
    '',
    `- **Is "always build immediately" uniformly best?** ${firstAll ? 'Yes, on every day. Rebalance the set.' : `No. Building at first chance ties or leads on ${wins('builds-first').length} of ${dailiesOnly.length} days (${names(wins('builds-first'))}).`}`,
    `- **Is "never build" uniformly best?** ${neverAll ? 'Yes, on every day. Rebalance the set.' : `No. Never building ties or leads on ${wins('never-builds').length} of ${dailiesOnly.length} days (${names(wins('never-builds'))}).`}`,
    `- **Building after a first deposit** ties or leads on ${wins('builds-after-deposit').length} of ${dailiesOnly.length} days (${names(wins('builds-after-deposit'))}).`,
    `- **Distinct best decisions:** ${distinct.size} different combinations of investment timing and bridges built are best across the ${dailiesOnly.length} days.`,
    `- **First deposit on the introductory map** (${intro.manifest.title}): ${seconds(fastest.result.firstDepositTick, intro.manifest)} with ${fastest.result.strategy} (target: about 5 s).`,
    `- **Check 9:** ${entries.reduce((n, e) => n + e.routes.filter((r) => r.problems.length === 0).length, 0)} of ${entries.reduce((n, e) => n + e.routes.length, 0)} transcripts passed replay verification and every invariant.`,
    ''
  );
}

const section = (entry: Entry): void => {
  const { manifest, routes, report, best } = entry;
  const name = `${manifest.dayKey}-${manifest.templateId}`;
  const costs = manifest.bridges.map((bridge) => `${bridge.id} (${bridge.cost})`).join(', ') || 'none';
  push(
    `### ${entry.isFixture ? 'Fixture' : `#${manifest.dailyNumber}`} · ${manifest.title} · ${manifest.dayKey}`,
    '',
    `> ${manifest.description}`,
    '',
    `Template \`${manifest.templateId}\` v${manifest.templateVersion} (${entry.family}) · content hash \`${manifest.contentHash.slice(0, 16)}…\` · ${manifest.logs.length} logs · bridges: ${costs}`,
    '',
    `![Best tested route on ${manifest.title}: ${best.result.strategy}](../content/reviews/${name}.svg)`,
    '',
    '| Strategy | Investment | Score | Spent | Bridges built | Deposits | First deposit | Unreachable logs |',
    '|---|---|---:|---:|---:|---:|---:|---:|'
  );
  const top = best.result.score;
  for (const route of [...routes].sort((a, b) => b.result.score - a.result.score)) {
    const r = route.result;
    const strong = r.score === top ? '**' : '';
    push(
      `| ${strong}${r.strategy}${strong} | ${KIND_LABEL[investmentOf(route.run.plan)]} | ${strong}${r.score}${strong} | ${r.spentLogs} | ${r.bridgesBuilt} | ${r.deposits} | ${seconds(r.firstDepositTick, manifest)} | ${r.unreachableLogs} |`
    );
  }
  const errors = report.issues.filter((issue) => issue.severity === 'error');
  const warnings = report.issues.filter((issue) => issue.severity === 'warning');
  push(
    '',
    `Best: ${describeBest(best)} with ${best.result.score} logs. Check 9: ${routes.filter((r) => r.problems.length === 0).length}/${routes.length} transcripts verified. Issues: ${errors.length === 0 && warnings.length === 0 ? 'none' : [...errors, ...warnings].map((issue) => `${issue.severity} ${issue.path}: ${issue.message}`).join('; ')}.`,
    ''
  );
};

if (dailiesOnly.length > 0) {
  push('## Daily maps', '');
  for (const entry of dailiesOnly) section(entry);
}
const fixtures = entries.filter((entry) => entry.isFixture);
if (fixtures.length > 0) {
  push('## Fixtures', '', 'Contract fixtures are simulated too, but they are not part of the launch set.', '');
  for (const entry of fixtures) section(entry);
}
push(
  '## Strategy glossary',
  '',
  '- **nearby-banking**: never builds; takes the logs nearest the lodge and banks every few logs.',
  '- **nearest-bridge-first**: builds the bridge whose anchor is nearest the lodge at the first chance, then takes the trips with the best logs per tick.',
  '- **densest-grove-first**: builds whatever reaches the densest grove (most logs within three tiles) at the first chance and empties that grove first.',
  '- **capacity-trips**: never builds; always fills the train to twelve before banking and keeps three seconds in hand.',
  '- **never-build**: never builds; best logs-per-tick trips.',
  '- **<bridge>-first-chance** / **<bridge>-after-deposit**: builds that bridge (after any bridge needed to reach it) straight away, or after banking one load while keeping its cost in reserve.',
  '- **all-bridges-first-chance** / **all-bridges-after-deposit**: builds every bridge, cheapest workable order.',
  '',
  'Scores are logs banked in the 60-second round. Spent logs went into bridges. Unreachable logs could not be reached with the bridges that route ended with.',
  ''
);

if (named.length === 0) write(docPath, lines.join('\n'));
if (check && stale > 0) {
  console.log(`${stale} review file(s) are out of date; run npm run simulate:content`);
  process.exit(1);
}
if (failures > 0) process.exit(1);
console.log(`${entries.length} manifest(s) simulated${check ? ', reviews up to date' : ''}`);
