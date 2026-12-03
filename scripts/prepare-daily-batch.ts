/**
 * prepare-daily-batch: materializes reviewed templates into draft daily
 * manifests for consecutive UTC days, for moderators to review and approve
 * by exact content hash on the server.
 *
 *   node --experimental-strip-types scripts/prepare-daily-batch.ts [options]
 *
 *   --launch YYYY-MM-DD  the stored launch day, daily #1 (default 2026-12-05)
 *   --start YYYY-MM-DD   the first day to fill (default: the launch day)
 *   --templates a,b,c    template IDs in day order (default DEFAULT_SCHEDULE)
 *   --out DIR            output directory (default content/dailies)
 *   --check              write nothing; exit 1 if any daily is missing or differs
 *   --force              replace an existing daily whose content differs
 *
 * Defaults produce the launch week: seven dailies for 2026-12-05 to
 * 2026-12-11, numbered #1 to #7 from launch day 2026-12-05, written to
 * content/dailies/<dayKey>-<templateId>.json. The daily number comes from
 * the calendar (time.ts dailyNumber), never from how many files exist.
 *
 * Every template is parsed, materialized and validated before anything is
 * written; one error stops the whole batch. A committed daily is frozen
 * content (D02): if a template or the materializer has changed since, the
 * script reports the difference and leaves the file alone. Use --force only
 * for drafts that no moderator has approved yet, because the new bytes get
 * a new hash and any approval of the old hash no longer applies.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DailyManifest } from '../src/shared/contracts/manifest.ts';
import { addDays, dailyNumber, isDayKey } from '../src/shared/contracts/time.ts';
import { formatManifest } from '../src/shared/challenges/format.ts';
import { materialize } from '../src/shared/challenges/materialize.ts';
import { parseTemplate } from '../src/shared/challenges/template.ts';
import { validateChallenge } from '../src/shared/challenges/validate.ts';

export const DEFAULT_LAUNCH_DAY = '2026-12-05';
/**
 * Launch-week order: the introductory shortcut first, then alternating
 * decisions (stay home, pick a fork, free loop or crossing, a far grove,
 * expensive versus cheap, a chain) so no family repeats on consecutive days.
 */
export const DEFAULT_SCHEDULE = [
  'mill-creek',
  'hearth-meadow',
  'beaver-fork',
  'oxbow-bend',
  'far-grove',
  'split-rock',
  'stepping-stones',
] as const;

const root = fileURLToPath(new URL('..', import.meta.url));

const fail = (message: string): never => {
  console.error(`prepare-daily-batch: ${message}`);
  process.exit(1);
};

const options = { launch: DEFAULT_LAUNCH_DAY, start: '', templates: [...DEFAULT_SCHEDULE] as string[], out: 'content/dailies', check: false, force: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]!;
  const value = (): string => argv[++i] ?? fail(`${arg} needs a value`);
  if (arg === '--launch') options.launch = value();
  else if (arg === '--start') options.start = value();
  else if (arg === '--templates') options.templates = value().split(',').map((id) => id.trim()).filter(Boolean);
  else if (arg === '--out') options.out = value();
  else if (arg === '--check') options.check = true;
  else if (arg === '--force') options.force = true;
  else fail(`unknown option ${arg}`);
}
if (!options.start) options.start = options.launch;
if (!isDayKey(options.launch)) fail(`--launch ${options.launch} is not a YYYY-MM-DD day`);
if (!isDayKey(options.start)) fail(`--start ${options.start} is not a YYYY-MM-DD day`);
if (options.templates.length === 0) fail('no templates given');
const outDir = isAbsolute(options.out) ? options.out : join(root, options.out);

type Planned = { dayKey: string; manifest: DailyManifest; path: string; text: string };
const planned: Planned[] = [];
let errors = 0;
options.templates.forEach((templateId, i) => {
  const dayKey = addDays(options.start, i);
  const number = dailyNumber(options.launch, dayKey);
  if (number < 1) {
    errors += 1;
    console.log(`FAIL ${dayKey} ${templateId}: the day is before launch day ${options.launch}`);
    return;
  }
  const source = join(root, 'content/templates', `${templateId}.json`);
  if (!existsSync(source)) {
    errors += 1;
    console.log(`FAIL ${dayKey} ${templateId}: no template at ${relative(root, source)}`);
    return;
  }
  const template = parseTemplate(JSON.parse(readFileSync(source, 'utf8')) as unknown);
  if (!template.ok) {
    errors += 1;
    console.log(`FAIL ${dayKey} ${templateId}: template errors`);
    for (const error of template.errors) console.log(`     ${error.path}: ${error.message}`);
    return;
  }
  const manifest = materialize(template.value, { dayKey, dailyNumber: number });
  const result = validateChallenge(manifest);
  for (const issue of result.issues) console.log(`     ${issue.severity} ${dayKey} ${templateId} ${issue.path}: ${issue.message}`);
  if (!result.ok) {
    errors += 1;
    console.log(`FAIL ${dayKey} ${templateId}: content validation failed`);
    return;
  }
  planned.push({ dayKey, manifest, path: join(outDir, `${dayKey}-${templateId}.json`), text: formatManifest(manifest) });
});
if (errors > 0) fail(`${errors} template(s) failed; nothing written`);

if (!options.check) mkdirSync(outDir, { recursive: true });
let differs = 0;
for (const { dayKey, manifest, path, text } of planned) {
  const shown = relative(root, path).startsWith('..') ? path : relative(root, path);
  const label = `${dayKey} #${manifest.dailyNumber} ${manifest.templateId.padEnd(16)} ${manifest.contentHash.slice(0, 12)}`;
  let existing: string | null = null;
  if (existsSync(path)) {
    try {
      existing = (JSON.parse(readFileSync(path, 'utf8')) as { contentHash?: string }).contentHash ?? '';
    } catch {
      existing = '';
    }
  }
  if (existing === manifest.contentHash) {
    console.log(`${label} unchanged  ${shown}`);
  } else if (options.check) {
    differs += 1;
    console.log(`${label} ${existing === null ? 'MISSING' : `DIFFERS from committed ${existing.slice(0, 12)}`}  ${shown}`);
  } else if (existing !== null && !options.force) {
    differs += 1;
    console.log(`${label} KEPT committed ${existing.slice(0, 12)} (template or generator changed; --force replaces unapproved drafts)  ${shown}`);
  } else {
    writeFileSync(path, text);
    console.log(`${label} ${existing === null ? 'written' : 'replaced'}    ${shown}`);
  }
}
if (differs > 0) {
  fail(options.check ? `${differs} daily file(s) missing or different` : `${differs} committed daily file(s) kept unchanged although the template now differs`);
}
