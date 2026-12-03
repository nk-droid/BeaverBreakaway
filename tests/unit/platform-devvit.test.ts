import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyExec, isConflictError } from '../../src/server/platform/devvit.ts';

describe('devvit adapter transaction classification (observed on Reddit)', () => {
  it('treats only the platform conflict error as a conflict', () => {
    assert.equal(isConflictError(new Error('2 UNKNOWN: redis: transaction failed')), true);
    assert.equal(isConflictError(new Error('redis: connection reset')), false);
    assert.equal(isConflictError(new Error('exec timeout')), false);
    assert.equal(isConflictError('redis: transaction failed'), false);
  });
  it('classifies committed replies', () => {
    assert.equal(classifyExec([5, 1], 2), 'committed');
    assert.equal(classifyExec(null, 1), 'conflict');
    assert.equal(classifyExec([], 1), 'conflict');
  });
});
