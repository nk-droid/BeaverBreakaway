/**
 * validate-challenge: schema, topology, resource and version checks for
 * challenge manifests, with a short review report per file.
 *
 *   npm run validate:content                 # every file in content/dailies and content/fixtures
 *   npm run validate:content -- path/to.json # specific files
 *
 * Runs validateChallenge (src/shared/challenges/validate.ts), which layers
 * the DAILY_CHALLENGES.md "Content validation" checks 1-8 and 10 on top of
 * parseManifest. Files in content/dailies must be named
 * <dayKey>-<templateId>.json. For each manifest whose template is in
 * content/templates, the report says whether the current template still
 * materializes to the same hash; a difference is information, not a
 * failure, because a committed daily never regenerates (D02).
 *
 * Exits nonzero if any manifest has an error. Warnings are printed only.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES } from '../src/shared/contracts/rules.ts';
import { materialize, parseTemplate, validateChallenge } from '../src/shared/challenges/index.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const files =
  args.length > 0
    ? args
    : ['content/dailies', 'content/fixtures'].flatMap((dir) => {
        try {
          return readdirSync(join(root, dir))
            .filter((name) => name.endsWith('.json'))
            .sort()
            .map((name) => join(dir, name));
        } catch {
          return [];
        }
      });

const seconds = (ticks: number, rate: number): string => `${(ticks / rate).toFixed(1)} s`;

let failed = 0;
const days = new Map<string, string[]>();
for (const file of files) {
  const path = file.startsWith('/') ? file : join(root, file);
  const shown = relative(root, path);
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${shown}\n     cannot read JSON: ${(error as Error).message}`);
    continue;
  }
  const result = validateChallenge(input);
  const problems = result.issues.filter((issue) => issue.severity === 'error');
  const manifest = result.manifest;

  const extra: string[] = [];
  if (manifest && basename(dirname(path)) === 'dailies') {
    const expected = `${manifest.dayKey}-${manifest.templateId}.json`;
    if (basename(path) !== expected) extra.push(`file name must be ${expected}`);
    days.set(manifest.dayKey, [...(days.get(manifest.dayKey) ?? []), shown]);
  }
  const ok = result.ok && extra.length === 0;
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${shown}${manifest ? ` ${manifest.contentHash.slice(0, 12)}` : ''}`);
  for (const message of extra) console.log(`     error: ${message}`);
  for (const issue of problems) console.log(`     error ${issue.path || '(manifest)'}: ${issue.message}`);
  if (!manifest) continue;

  const rate = RULES[manifest.rulesVersion].ticksPerSecond;
  console.log(`     #${manifest.dailyNumber} ${manifest.dayKey} "${manifest.title}" (${manifest.templateId} v${manifest.templateVersion}, ${manifest.generatorVersion})`);
  console.log(`     ${manifest.description}`);
  const analysis = result.analysis;
  if (analysis) {
    const first = analysis.firstDepositTicks === null ? 'none' : `~${seconds(analysis.firstDepositTicks, rate)}`;
    console.log(
      `     logs ${analysis.totalLogs}: ${analysis.freeLogs} free, ${analysis.reachableLogs} reachable; first deposit ${first}; ${analysis.payloadBytes} bytes`
    );
    for (const bridge of analysis.bridges) {
      const route = bridge.wayRoundTiles === null ? 'no way round' : `saves ${bridge.wayRoundTiles - bridge.crossingTiles} steps (${bridge.wayRoundTiles} round, ${bridge.crossingTiles} across)`;
      const access = bridge.reachableBeforeBuilding ? '' : ', anchor only after another bridge';
      console.log(
        `     ${bridge.id} cost ${bridge.cost}: ${route}; opens ${bridge.logsOpenedAlone} logs on its own, ${bridge.logsUnlocked} need it${access}${bridge.fundable ? '' : '; NEVER FUNDABLE'}`
      );
    }
  }
  for (const issue of result.issues.filter((entry) => entry.severity === 'warning')) {
    console.log(`     warning ${issue.path || '(manifest)'}: ${issue.message}`);
  }

  const templatePath = join(root, 'content/templates', `${manifest.templateId}.json`);
  if (existsSync(templatePath)) {
    const template = parseTemplate(JSON.parse(readFileSync(templatePath, 'utf8')) as unknown);
    if (!template.ok) {
      console.log(`     template ${manifest.templateId} does not parse; run prepare-daily-batch for details`);
    } else {
      const again = materialize(template.value, { dayKey: manifest.dayKey, dailyNumber: manifest.dailyNumber });
      console.log(
        again.contentHash === manifest.contentHash
          ? `     reproducible from content/templates/${manifest.templateId}.json v${template.value.templateVersion}`
          : `     note: the current template (v${template.value.templateVersion}) no longer reproduces this hash; the committed manifest stands`
      );
    }
  }
}
for (const [day, paths] of days) {
  if (paths.length > 1) console.log(`warning: ${paths.length} drafts for ${day}: ${paths.join(', ')} (approve at most one)`);
}
console.log(`${files.length - failed}/${files.length} manifests valid`);
if (failed > 0) process.exit(1);
