import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { TRAINING_ID, buildTrainingRiver, trainingModuleSource } from '../../scripts/bundle-training.ts';
import { TRAINING_RIVER } from '../../src/client/game/trainingRiver.ts';
import { parseManifest, type DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { replayRun } from '../../src/shared/game/index.ts';
import { idleFrames } from '../../src/shared/contracts/api.ts';

const fixture = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

describe('bundled training river', () => {
  it('matches the generator output exactly (no drift)', () => {
    const expected = buildTrainingRiver(fixture);
    assert.deepEqual(TRAINING_RIVER, expected);
    const committed = readFileSync(new URL('../../src/client/game/trainingRiver.ts', import.meta.url), 'utf8');
    assert.equal(committed, trainingModuleSource(expected), 'regenerate with scripts/bundle-training.ts');
  });

  it('is a valid, playable manifest that is clearly not a daily', () => {
    const parsed = parseManifest(JSON.parse(JSON.stringify(TRAINING_RIVER)) as unknown);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.equal(TRAINING_RIVER.challengeId, TRAINING_ID);
    assert.notEqual(TRAINING_RIVER.contentHash, fixture.contentHash);
    assert.ok(replayRun(TRAINING_RIVER, idleFrames()).ok);
  });
});
