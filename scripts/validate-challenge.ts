/**
 * validate-challenge: structural validation of challenge manifests.
 *
 *   npm run validate:content                 # every file in content/dailies and content/fixtures
 *   npm run validate:content -- path/to.json # specific files
 *
 * M0 provides schema, range, version and hash checks (contracts/manifest).
 * A40 owns this script from here and adds topology, resource feasibility
 * and zone-overlap checks (DAILY_CHALLENGES.md "Content validation").
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '../src/shared/contracts/manifest.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const files =
  args.length > 0
    ? args
    : ['content/dailies', 'content/fixtures'].flatMap((dir) => {
        try {
          return readdirSync(join(root, dir))
            .filter((name) => name.endsWith('.json'))
            .map((name) => join(dir, name));
        } catch {
          return [];
        }
      });

let failed = 0;
for (const file of files) {
  const path = file.startsWith('/') ? file : join(root, file);
  const result = parseManifest(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  if (result.ok) {
    console.log(`ok   ${file} ${result.value.contentHash.slice(0, 12)}`);
  } else {
    failed += 1;
    console.log(`FAIL ${file}`);
    for (const error of result.errors) console.log(`     ${error.path}: ${error.message}`);
  }
}
console.log(`${files.length - failed}/${files.length} manifests valid`);
if (failed > 0) process.exit(1);
