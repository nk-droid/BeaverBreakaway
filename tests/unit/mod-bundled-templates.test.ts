import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { TEMPLATES_DIR, TEMPLATE_BUNDLE_PATH, renderTemplateBundle } from '../../scripts/bundle-templates.ts';
import { BUNDLED_TEMPLATES, BUNDLED_TEMPLATE_FILES } from '../../src/server/content/bundledTemplates.ts';
import { DEFAULT_SCHEDULE } from '../../src/shared/challenges/batch.ts';
import { parseTemplate } from '../../src/shared/challenges/template.ts';

describe('bundled challenge templates', () => {
  it('the generated module matches content/templates exactly (run scripts/bundle-templates.ts if this fails)', () => {
    const files = readdirSync(TEMPLATES_DIR).filter((name) => name.endsWith('.json')).sort();
    assert.deepEqual(BUNDLED_TEMPLATE_FILES, files);
    assert.deepEqual(
      BUNDLED_TEMPLATES,
      files.map((name) => JSON.parse(readFileSync(new URL(name, TEMPLATES_DIR), 'utf8')) as unknown)
    );
    assert.equal(readFileSync(TEMPLATE_BUNDLE_PATH, 'utf8'), renderTemplateBundle());
  });

  it('every bundled template parses and the rotation names only bundled templates', () => {
    const ids = BUNDLED_TEMPLATES.map((input) => {
      const parsed = parseTemplate(input);
      assert.equal(parsed.ok, true);
      return parsed.ok ? parsed.value.templateId : '';
    });
    for (const id of DEFAULT_SCHEDULE) assert.ok(ids.includes(id), id);
  });
});
