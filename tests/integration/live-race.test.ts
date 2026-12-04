import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { ApiError } from '../../src/shared/contracts/api.ts';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import {
  LIVE_RULES,
  LiveKeys,
  liveChannel,
  sampleDeadline,
  sampleFinalAt,
  type LiveInputAck,
  type LiveJoinResponse,
  type LiveMatchSnapshot,
  type LiveRealtimeMessage,
  type LiveResultResponse,
} from '../../src/shared/contracts/live.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import type { LiveScorer } from '../../src/server/services/live-engine.ts';
import { call, world, type World } from './ranking-support.ts';

/**
 * D-042: the race between an input write that passed its deadline check and
 * a snapshot taken just after that deadline, reproduced deterministically by
 * holding one Redis call at a gate while the fake clock moves.
 */

/** Scores one log per build press, so a single stored sample changes the result. */
const stubEngine: LiveScorer = {
  replayLiveMatch(manifest, frames) {
    const scores = frames.map((slot) => slot.filter((s) => s?.build === true).length);
    return {
      ok: true,
      summaries: scores.map((score, slot) => ({ slot, score, bestHaul: Math.min(score, 12), deposits: score > 0 ? 1 : 0, bridgesBuilt: 0, bumps: 0, logsLost: 0, firstDepositTick: null })),
      finalStateHash: canonicalHash(scores),
      state: { rulesVersion: 'bb-live-1', contentHash: manifest.contentHash, tick: 1800, finished: true, beavers: [], worldLogs: [], spent: [], bridges: {}, bridgeBuilders: {} },
    };
  },
};

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;
const SAMPLE = 40;

const liveAs = (w: World, userId: string): Hono =>
  createLiveRoutes(
    { ...w.p, context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: userId }) },
    stubEngine
  );

/** A gate on one Redis method: calls matching `when` wait until `open()`; `entered` resolves when one is held. */
const gate = <K extends 'hSetNX' | 'get'>(w: World, method: K, when: (key: string) => boolean) => {
  const redis = w.p.redis as unknown as Record<K, (key: string, ...rest: unknown[]) => Promise<unknown>>;
  const original = redis[method];
  let release!: () => void;
  let held!: () => void;
  const opened = new Promise<void>((resolve) => (release = resolve));
  const entered = new Promise<void>((resolve) => (held = resolve));
  let armed = true;
  redis[method] = async (key: string, ...rest: unknown[]) => {
    if (armed && when(key)) {
      armed = false;
      held();
      await opened;
    }
    return original(key, ...rest);
  };
  return { entered, open: () => release(), restore: () => void (redis[method] = original) };
};

const seated = async () => {
  const w = await world();
  const alice = liveAs(w, 't2_alice');
  const bob = liveAs(w, 't2_bob');
  const joined = (await call<LiveJoinResponse>(alice, 'POST', '/api/live/join', {})).body;
  await call(bob, 'POST', '/api/live/join', {});
  return { w, alice, bob, matchId: joined.matchId, start: ms(joined.startAt), resultAt: ms(joined.resultAt) };
};

const press = (app: Hono, matchId: string, sample: number) =>
  call<LiveInputAck & ApiError>(app, 'POST', '/api/live/inputs', { matchId, from: sample, directions: [64], builds: [sample] });

const relayed = (w: World, matchId: string): LiveRealtimeMessage[] =>
  w.p.realtime.sent.filter((m) => m.channel === liveChannel(matchId)).map((m) => m.message as LiveRealtimeMessage);

describe('live sample finality race (D-042)', () => {
  it('never confirms a sample whose accepted write is still landing after its deadline', async () => {
    const { w, alice, bob, matchId, start, resultAt } = await seated();
    const deadline = sampleDeadline(start, SAMPLE);
    w.p.clock.set(deadline - 100);
    const held = gate(w, 'hSetNX', (key) => key === LiveKeys.inputs(matchId, 0));
    const pending = press(alice, matchId, SAMPLE);
    await held.entered;

    // The write passed both clock checks but has not landed yet; a snapshot after the deadline:
    w.p.clock.set(deadline + 1);
    const early = await call<LiveMatchSnapshot>(bob, 'GET', `/api/live/match/${matchId}?since=${SAMPLE}`);
    assert.deepEqual(early.body.inputs[0]?.directions, [], 'the sample is not stored yet');
    assert.ok(early.body.confirmedThrough < SAMPLE, 'so it must not be called final (no input) yet');

    held.open();
    const ack = await pending;
    held.restore();
    assert.deepEqual([ack.status, ack.body.accepted, ack.body.late], [200, [SAMPLE], []]);
    assert.deepEqual(relayed(w, matchId).filter((m) => m.t === 'inputs'), [{ t: 'inputs', slot: 0, from: SAMPLE, d: [64], b: [SAMPLE] }]);

    w.p.clock.set(sampleFinalAt(start, SAMPLE) + 1);
    const final = await call<LiveMatchSnapshot>(bob, 'GET', `/api/live/match/${matchId}?since=${SAMPLE}`);
    assert.ok(final.body.confirmedThrough >= SAMPLE);
    assert.deepEqual([final.body.inputs[0]?.directions[0], final.body.inputs[0]?.builds], [64, [SAMPLE]], 'final snapshot includes it');

    w.p.clock.set(resultAt);
    const result = await call<LiveResultResponse>(bob, 'POST', '/api/live/result', { matchId });
    assert.deepEqual(result.body.standings.find((s) => s.slot === 0)?.score, 1, 'and so does the result');
  });

  it('drops a write whose commit would start more than half the margin after the deadline, and never relays it', async () => {
    const { w, alice, bob, matchId, start, resultAt } = await seated();
    const deadline = sampleDeadline(start, SAMPLE);
    w.p.clock.set(deadline);
    // Hold the request after its acceptance check (it read the clock at the deadline) ...
    const held = gate(w, 'get', (key) => key === LiveKeys.match(matchId));
    const pending = press(alice, matchId, SAMPLE);
    await held.entered;
    // ... until its commit would start 1 ms too late.
    w.p.clock.set(deadline + LIVE_RULES.commitMarginMs / 2 + 1);
    held.open();
    const ack = await pending;
    held.restore();
    assert.deepEqual([ack.status, ack.body.accepted, ack.body.late], [200, [], [SAMPLE]]);
    assert.equal(await w.p.redis.hGet(LiveKeys.inputs(matchId, 0), String(SAMPLE)), undefined, 'not stored');
    assert.deepEqual(relayed(w, matchId).filter((m) => m.t === 'inputs'), [], 'not relayed');

    w.p.clock.set(resultAt);
    const result = await call<LiveResultResponse>(bob, 'POST', '/api/live/result', { matchId });
    assert.equal(result.body.standings.find((s) => s.slot === 0)?.score, 0, 'the replay never sees it');
  });

  it('still commits a write that starts exactly half the margin after the deadline', async () => {
    const { w, alice, matchId, start } = await seated();
    const deadline = sampleDeadline(start, SAMPLE);
    w.p.clock.set(deadline);
    const held = gate(w, 'get', (key) => key === LiveKeys.match(matchId));
    const pending = press(alice, matchId, SAMPLE);
    await held.entered;
    w.p.clock.set(deadline + LIVE_RULES.commitMarginMs / 2);
    held.open();
    const ack = await pending;
    held.restore();
    assert.deepEqual([ack.body.accepted, ack.body.late], [[SAMPLE], []]);
    assert.equal(await w.p.redis.hGet(LiveKeys.inputs(matchId, 0), String(SAMPLE)), `64!`);
    assert.ok(deadline + LIVE_RULES.commitMarginMs / 2 < sampleFinalAt(start, SAMPLE), 'committed before it is final');
  });
});
