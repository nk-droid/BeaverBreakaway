import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  TEMPLATE_FAMILIES,
  materialize,
  parseTemplate,
  validateChallenge,
  type ChallengeTemplate,
} from '../../src/shared/challenges/index.ts';

const dir = new URL('../../content/templates/', import.meta.url);
const templates = (): ChallengeTemplate[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const parsed = parseTemplate(JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as unknown);
      assert.ok(parsed.ok, `${name}: ${JSON.stringify(!parsed.ok && parsed.errors)}`);
      assert.equal(`${parsed.value.templateId}.json`, name, 'file name matches templateId');
      return parsed.value;
    });

describe('the draft template set', () => {
  it('has more than 90 templates covering all five families', () => {
    const set = templates();
    assert.ok(set.length > 90);
    assert.equal(set.length, 98);
    assert.deepEqual([...new Set(set.map((t) => t.family))].sort(), [...TEMPLATE_FAMILIES].sort());
  });

  it('materializes every template into a manifest that passes content validation cleanly', () => {
    for (const template of templates()) {
      const result = validateChallenge(materialize(template, { dayKey: '2026-12-05', dailyNumber: 1 }));
      assert.deepEqual(result.issues, [], template.templateId);
      assert.equal(result.ok, true);
      assert.ok(result.analysis!.bridges.every((bridge) => bridge.fundable), `${template.templateId}: every bridge is fundable`);
    }
  });

  it('varies bridge costs across 2-5, lodge positions and bridge counts', () => {
    const set = templates();
    const costs = new Set(set.flatMap((t) => t.bridges.map((bridge) => bridge.cost)));
    assert.deepEqual([...costs].sort(), [2, 3, 4, 5]);
    const lodges = new Set(
      set.map((t) => {
        const y = t.map.findIndex((row) => row.includes('H'));
        return `${t.map[y]!.indexOf('H')},${y}`;
      })
    );
    assert.ok(lodges.size >= 6, `lodges at ${[...lodges].join(' ')}`);
    assert.deepEqual([...new Set(set.map((t) => t.bridges.length))].sort(), [1, 2]);
  });

  it('keeps titles short and strategic descriptions to one line of at most 160 characters', () => {
    for (const template of templates()) {
      assert.ok(template.title.length <= 60);
      assert.ok(template.description.length <= 160, template.templateId);
      assert.ok(!template.description.includes('\n'));
    }
  });

  it('lets the introductory map bank a first log within about five seconds', () => {
    const intro = templates().find((t) => t.templateId === 'mill-creek')!;
    const analysis = validateChallenge(materialize(intro, { dayKey: '2026-12-05', dailyNumber: 1 })).analysis!;
    assert.ok(analysis.firstDepositTicks !== null && analysis.firstDepositTicks <= 150, `${analysis.firstDepositTicks} ticks`);
  });
});
