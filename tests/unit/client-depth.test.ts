import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setDepthIfChanged } from '../../src/client/game/depth.ts';

it('leaves a stationary actor out of the depth-sort queue, while preserving crossings', () => {
  let sorts = 0;
  const actor = {
    depth: 10,
    setDepth(depth: number) {
      this.depth = depth;
      sorts++;
    },
  };
  for (let i = 0; i < 120; i++) setDepthIfChanged(actor, 10);
  assert.equal(sorts, 0);
  setDepthIfChanged(actor, 10.25);
  setDepthIfChanged(actor, 9.9);
  assert.equal(sorts, 2);
  assert.equal(actor.depth, 9.9);
});
