import assert from 'node:assert/strict';
import { it } from 'node:test';
import { touchCapability } from '../../src/client/shell/device.ts';

it('recognises touch-only surfaces with no primary pointer while preserving hybrid desktop input', () => {
  assert.equal(touchCapability(false, false, false, 5), true);
  assert.equal(touchCapability(true, false, false, 5), true);
  assert.equal(touchCapability(false, true, true, 10), false);
  assert.equal(touchCapability(false, false, false, 0), false);
});
