import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiError } from '../../src/shared/contracts/api.ts';
import { call, playRun, visit, world } from './ranking-support.ts';

describe('POST /api/share direct thread comments', () => {
  it('posts a verified result once to the Reddit post comments and refuses duplicates', async () => {
    const w = await world();
    visit(w.p, w.today, 't2_alice');

    const before = await call<{ posted?: boolean } & ApiError>(w.app, 'POST', '/api/share', {
      challengeId: w.today.manifest.challengeId,
      dayKey: w.today.manifest.dayKey,
    });
    assert.equal(before.status, 409);
    assert.equal(before.body.code, 'CONFLICT');

    const played = await playRun(w, 'bridge');
    assert.equal(played.reply.status, 200);

    const shared = await call<{ posted: boolean }>(w.app, 'POST', '/api/share', {
      challengeId: w.today.manifest.challengeId,
      dayKey: w.today.manifest.dayKey,
    });
    assert.equal(shared.status, 200);
    assert.equal(shared.body.posted, true);
    assert.equal(w.p.reddit.comments.length, 1);
    assert.equal(w.p.reddit.comments[0]?.postId, w.today.postId);
    assert.match(w.p.reddit.comments[0]?.text ?? '', /u\/name_t2_alice/);
    assert.match(w.p.reddit.comments[0]?.text ?? '', /Beaver Breakaway/);

    const dup = await call<{ posted?: boolean } & ApiError>(w.app, 'POST', '/api/share', {
      challengeId: w.today.manifest.challengeId,
      dayKey: w.today.manifest.dayKey,
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'CONFLICT');
    assert.equal(w.p.reddit.comments.length, 1);
  });
});
