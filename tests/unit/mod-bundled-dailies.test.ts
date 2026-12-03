import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { BUNDLE_PATH, DAILIES_DIR, renderBundle } from '../../scripts/bundle-dailies.ts';
import { BUNDLED_DAILIES, BUNDLED_DAILY_FILES } from '../../src/server/content/bundledDailies.ts';
import { parseManifest } from '../../src/shared/contracts/manifest.ts';

describe('A70 bundled reviewed drafts', () => {
  it('the generated module matches content/dailies exactly (run scripts/bundle-dailies.ts if this fails)', () => {
    const files = readdirSync(DAILIES_DIR).filter((name) => name.endsWith('.json')).sort();
    assert.deepEqual(BUNDLED_DAILY_FILES, files);
    assert.deepEqual(
      BUNDLED_DAILIES,
      files.map((name) => JSON.parse(readFileSync(new URL(name, DAILIES_DIR), 'utf8')) as unknown)
    );
    assert.equal(readFileSync(BUNDLE_PATH, 'utf8'), renderBundle());
  });

  it('every bundled draft is a valid manifest with its committed hash', () => {
    assert.equal(BUNDLED_DAILIES.length, 7);
    for (const draft of BUNDLED_DAILIES) assert.equal(parseManifest(draft).ok, true);
  });
});
