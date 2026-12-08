import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { buildHintLabel } from '../../src/client/input/controller.ts';
import { InputBatcher } from '../../src/client/live/batcher.ts';
import { liveEngine } from '../../src/client/live/engine.ts';
import { InputTable, SAMPLES } from '../../src/client/live/inputs.ts';
import { LiveNet, POLL_RECOVERY_MS, lastFinalSample, type RealtimeConnector } from '../../src/client/live/net.ts';
import { LiveSimulation } from '../../src/client/live/rollback.ts';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import { checkLiveInvariants } from '../../src/shared/game/live/index.ts';
import { LIVE_RULES, sampleDeadline, sampleFinalAt, type LiveRealtimeMessage } from '../../src/shared/contracts/live.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';

const MANIFEST = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;
const START = 1_000_000;
const at = (sample: number): number => START + sample * 100 + 34;
const ack = (accepted: number[], late: number[] = []) => ({ accepted, late, serverNow: new Date(START).toISOString() });

describe('input batcher (D-037)', () => {
  it('sends at most every inputBatchMs, covering every pending sample', () => {
    const batcher = new InputBatcher('m1', START);
    batcher.record(0, 0, false);
    const first = batcher.take(at(0));
    assert.deepEqual(first, { matchId: 'm1', from: 0, directions: [0], builds: [] });
    batcher.ack(first!, ack([0]));
    batcher.record(1, 64, false);
    assert.equal(batcher.take(at(1)), null, 'not due 100 ms after the last batch');
    batcher.record(2, 64, true);
    const second = batcher.take(at(2));
    assert.deepEqual(second, { matchId: 'm1', from: 1, directions: [64, 64], builds: [2] }, 'acknowledged samples are not resent');
  });

  it('over a steady second it sends five batches, each sample once', () => {
    const batcher = new InputBatcher('m1', START);
    const batches: { from: number; n: number }[] = [];
    for (let k = 0; k < 10; k += 1) {
      batcher.record(k, 128, false);
      for (let ms = 0; ms < 100; ms += 16) {
        const batch = batcher.take(at(k) + ms);
        if (batch) {
          batches.push({ from: batch.from, n: batch.directions.length });
          batcher.ack(batch, ack(batch.directions.map((_, i) => batch.from + i)));
        }
      }
    }
    assert.equal(batches.length, 5);
    assert.equal(batches.reduce((n, b) => n + b.n, 0), 9, 'samples 0..8, each sent once');
    assert.deepEqual(batches.map((b) => b.from), [0, 1, 3, 5, 7]);
    const last = batcher.take(at(9) + 100);
    assert.deepEqual([last?.from, last?.directions.length], [9, 1], 'the tenth goes out with the next batch');
  });

  it('resends unacknowledged samples until their deadline, then reports them once as final', () => {
    const batcher = new InputBatcher('m1', START);
    batcher.record(0, 0, true);
    const lost = batcher.take(at(0))!;
    batcher.failed(lost);
    batcher.record(1, 0, false);
    batcher.record(2, 0, false);
    const retry = batcher.take(at(2))!;
    assert.equal(retry.from, 0, 'the lost sample goes out again');
    assert.deepEqual(retry.builds, [0]);
    batcher.failed(retry);
    const deadline0 = sampleDeadline(START, 0);
    assert.equal(deadline0, START + LIVE_RULES.inputGraceMs);
    const after = batcher.take(deadline0 + 1)!;
    assert.equal(after.from, 1, 'a sample past its deadline is not sent again');
    assert.deepEqual(batcher.expire(deadline0 + 1), [0]);
    assert.deepEqual(batcher.expire(deadline0 + 50), [], 'reported once');
    assert.equal(batcher.state(0), 'expired');
  });

  it('treats samples the server calls late as final and never resends them', () => {
    const batcher = new InputBatcher('m1', START);
    for (let k = 0; k < 3; k += 1) batcher.record(k, 32, false);
    const batch = batcher.take(at(2))!;
    const { late } = batcher.ack(batch, ack([1, 2], [0]));
    assert.deepEqual(late, [0]);
    assert.equal(batcher.state(0), 'late');
    assert.equal(batcher.state(2), 'acked');
    batcher.record(3, 32, false);
    assert.equal(batcher.take(at(5))!.from, 3);
  });

  it('never sends more than twenty samples in one batch (server limit)', () => {
    const batcher = new InputBatcher('m1', START);
    for (let k = 0; k < 24; k += 1) batcher.record(k, 0, false);
    const batch = batcher.take(at(5))!;
    assert.equal(batch.from, 0);
    assert.equal(batch.directions.length, 20);
    batcher.ack(batch, ack(batch.directions.map((_, i) => i)));
    assert.deepEqual(batcher.take(at(5) + 200)?.from, 20);
  });

  it('sends newer pending samples right away instead of stalling behind an in-flight batch', () => {
    const batcher = new InputBatcher('m1', START);
    batcher.record(0, 0, false);
    batcher.record(1, 0, false);
    const first = batcher.take(at(1))!;
    assert.deepEqual([first.from, first.directions.length], [0, 2]);
    batcher.record(2, 64, false);
    batcher.record(3, 64, false);
    // Batch 0..1 is still in flight; 2..3 must still go out at the next cadence instead of starving.
    const second = batcher.take(at(3))!;
    assert.deepEqual([second.from, second.directions], [2, [64, 64]]);
    // After the resend cooldown elapses without an ack, 0..1 become eligible to retry cleanly.
    const retry = batcher.take(at(1) + 750)!;
    assert.equal(retry.from, 0);
  });

  it('limits open requests, and a forced flush skips the cadence (page hiding)', () => {
    const batcher = new InputBatcher('m1', START, { maxInFlight: 1 });
    batcher.record(0, 0, false);
    batcher.take(at(0));
    batcher.record(1, 0, false);
    assert.equal(batcher.take(at(0) + 500), null, 'one request open');
    assert.equal(batcher.take(at(0) + 10, true)?.from, 0, 'forced');
  });
});

describe('input table', () => {
  it('confirms held-direction predictions without replay, while corrections and builds stay dirty', () => {
    const table = new InputTable(1);
    assert.equal(table.set(0, 0, 256, false), false, 'initial idle is already predicted');
    assert.equal(table.set(0, 1, 64, false), true);
    table.takeDirty();
    for (let k = 2; k < 500; k++) assert.equal(table.set(0, k, 64, false), false);
    assert.equal(table.confirmedBelow(), 500, 'confirmation still advances');
    assert.equal(table.takeDirty(), Infinity);
    assert.equal(table.set(0, 500, 64, true), true, 'build is never predicted');
    assert.equal(table.takeDirty(), 500);
    assert.equal(table.set(0, 501, null, false, true), false, 'missing repeats direction without build');
    assert.equal(table.set(0, 502, 128, false), true, 'changed direction must replay');
    assert.equal(table.takeDirty(), 502);
    assert.equal(table.set(0, 502, null, false, true), true, 'removing a real direction must replay');
  });
  it('keeps the first value, lets the server overwrite, and marks the earliest change', () => {
    const table = new InputTable(2);
    assert.equal(table.sampleFor(1, 5), null, 'unknown is predicted as repeat-previous');
    assert.ok(table.set(1, 5, 64, true));
    assert.ok(!table.set(1, 5, 0, false), 'first value wins');
    assert.deepEqual(table.sampleFor(1, 5), { sample: 5, direction: 64, build: true });
    assert.ok(table.set(1, 5, null, false, true), 'authoritative correction');
    assert.equal(table.cell(1, 5), 'missing');
    table.set(0, 9, 0, false);
    assert.equal(table.takeDirty(), 5);
    assert.equal(table.takeDirty(), Number.POSITIVE_INFINITY);
  });

  it('finalizing unknown samples as missing needs no correction, and tracks the confirmed point and gaps', () => {
    const table = new InputTable(2);
    table.apply(0, { from: 0, directions: [0, 0, 0], builds: [] });
    table.apply(1, { from: 0, directions: [128], builds: [] });
    assert.equal(table.confirmedBelow(), 1);
    table.takeDirty();
    table.finalizeThrough(2);
    assert.equal(table.takeDirty(), Number.POSITIVE_INFINITY, 'missing equals the prediction');
    assert.equal(table.confirmedBelow(), 3);
    table.apply(1, { from: 6, directions: [128], builds: [] });
    assert.ok(table.hasGap(), 'slot 1 skipped 3..5');
    table.apply(1, { from: 3, directions: [128, 128, 128], builds: [] });
    assert.ok(!table.hasGap());
  });
});

/** Random but plausible inputs: held directions that change now and then, rare builds, some missing samples. */
const arbitraryMatch = (players: number) =>
  fc.array(
    fc.array(fc.record({ change: fc.integer({ min: 0, max: 9 }), direction: fc.constantFrom(0, 32, 64, 96, 128, 160, 192, 224, 256), build: fc.integer({ min: 0, max: 40 }), missing: fc.integer({ min: 0, max: 30 }) }), {
      minLength: SAMPLES / 20,
      maxLength: SAMPLES / 20,
    }),
    { minLength: players, maxLength: players }
  );

type Spec = { change: number; direction: number; build: number; missing: number }[][];
const expand = (spec: Spec): (InputSample | null)[][] =>
  spec.map((blocks) => {
    const out: (InputSample | null)[] = [];
    let direction = 256;
    for (const block of blocks) {
      if (block.change < 4) direction = block.direction;
      for (let i = 0; i < 20; i += 1) {
        const sample = out.length;
        out.push(block.missing === 0 && i > 15 ? null : { sample, direction, build: block.build === 0 && i === 3 });
      }
    }
    return out;
  });

/** Plays the match through the rollback simulation, delivering every sample with the given delay and order. */
const playWithArrival = (frames: (InputSample | null)[][], delays: (slot: number, sample: number) => number, shuffleSeed: number): LiveSimulation => {
  const players = frames.length;
  const table = new InputTable(players);
  const sim = new LiveSimulation(liveEngine, MANIFEST, players, table);
  const inbox: { due: number; slot: number; sample: number; order: number }[] = [];
  let order = shuffleSeed;
  for (let slot = 0; slot < players; slot += 1) {
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      order = (order * 1103515245 + 12345) % 2147483648;
      if (frames[slot]![sample] !== null) inbox.push({ due: sample + delays(slot, sample), slot, sample, order });
    }
  }
  inbox.sort((a, b) => a.due - b.due || a.order - b.order);
  let next = 0;
  for (let now = 0; now < SAMPLES + 12; now += 1) {
    while (next < inbox.length && inbox[next]!.due <= now) {
      const { slot, sample } = inbox[next]!;
      const frame = frames[slot]![sample]!;
      table.set(slot, sample, frame.direction, frame.build);
      next += 1;
    }
    // The deadline: six samples later every slot's sample is final.
    table.finalizeThrough(now - 7);
    sim.advanceTo(Math.min(1800, (now + 1) * 3));
  }
  return sim;
};

describe('rollback simulation (shared bb-live-1 engine)', () => {
  it('interpolates the actual last two ticks after a same-tick rollback and catch-up', () => {
    const table = new InputTable(2);
    table.apply(0, { from: 0, directions: Array(20).fill(64), builds: [] });
    table.apply(1, { from: 0, directions: Array(20).fill(0), builds: [] });
    const sim = new LiveSimulation(liveEngine, MANIFEST, 2, table);
    sim.advanceTo(17);
    table.set(1, 2, 128, false, true);
    table.set(1, 4, 64, false, true);
    sim.advanceTo(17); // Corrects history without advancing the displayed tick.
    const reference = liveEngine.createLiveGame(MANIFEST, 2);
    const check = (tick: number): void => {
      while (reference.state.tick < tick - 1) {
        const n = reference.state.tick;
        liveEngine.stepLiveGame(reference, n % 3 === 0 ? [table.sampleFor(0, n / 3), table.sampleFor(1, n / 3)] : []);
      }
      const before = reference.state.beavers.map((b) => ({ x: b.playerX, y: b.playerY }));
      const n = reference.state.tick;
      liveEngine.stepLiveGame(reference, n % 3 === 0 ? [table.sampleFor(0, n / 3), table.sampleFor(1, n / 3)] : []);
      assert.equal(sim.hash(), liveEngine.hashLiveState(reference.state));
      for (let slot = 0; slot < 2; slot++) {
        const after = reference.state.beavers[slot]!;
        assert.deepEqual(sim.pose(slot, 0), before[slot]);
        assert.deepEqual(sim.pose(slot, 1), { x: after.playerX, y: after.playerY });
        assert.deepEqual(sim.pose(slot, 0.5), { x: (before[slot]!.x + after.playerX) / 2, y: (before[slot]!.y + after.playerY) / 2 });
      }
    };
    check(17);
    sim.advanceTo(50); // Many ticks in one rendering frame still use just the last pair.
    check(50);
  });
  it('a late turn still replays correctly through an already-confirmed held direction', () => {
    const frames = Array.from({ length: 2 }, () => Array.from({ length: SAMPLES }, (_, sample) => ({ sample, direction: 0, build: false })));
    frames[1]![2] = { sample: 2, direction: 128, build: true };
    const sim = playWithArrival(frames, (slot, sample) => slot === 1 && sample === 2 ? 4 : 0, 1);
    const reference = liveEngine.replayLiveMatch(MANIFEST, frames);
    assert.ok(reference.ok);
    assert.equal(sim.hash(), reference.finalStateHash);
    assert.ok(sim.rollbacks > 0, 'the actual correction is preserved');
  });
  it('delayed confirmations of eight held directions need no repeated rollbacks and match server replay', () => {
    const frames = Array.from({ length: 8 }, (_, slot) => Array.from({ length: SAMPLES }, (_, sample) => ({ sample, direction: slot * 32, build: false })));
    const sim = playWithArrival(frames, (_slot, sample) => sample === 0 ? 0 : 3, 1);
    const reference = liveEngine.replayLiveMatch(MANIFEST, frames);
    assert.ok(reference.ok);
    assert.equal(sim.hash(), reference.finalStateHash);
    assert.equal(sim.rollbacks, 0, 'a correct prediction never replays the simulation');
  });
  it('in-order arrival matches the server replay exactly', () => {
    const frames = expand(fc.sample(arbitraryMatch(3), { numRuns: 1, seed: 7 })[0]!);
    const reference = liveEngine.replayLiveMatch(MANIFEST, frames);
    assert.ok(reference.ok);
    const sim = playWithArrival(frames, () => 0, 1);
    assert.equal(sim.game.state.tick, 1800);
    assert.equal(sim.hash(), reference.finalStateHash);
    assert.equal(sim.rollbacks, 0, 'nothing was ever wrong');
  });

  it('shuffled and late arrival gives the same final hash as in-order arrival (property)', () => {
    fc.assert(
      fc.property(arbitraryMatch(4), fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 0, max: 6 }), (spec, seed, maxDelay) => {
        const frames = expand(spec as Spec);
        const reference = liveEngine.replayLiveMatch(MANIFEST, frames);
        assert.ok(reference.ok);
        const delay = (slot: number, sample: number): number => (slot === 0 ? 0 : ((sample * 7 + slot * 13 + seed) % (maxDelay + 1)));
        const sim = playWithArrival(frames, delay, seed);
        assert.equal(sim.hash(), reference.finalStateHash);
        assert.deepEqual(checkLiveInvariants(sim.game), [], 'a rolled-back state is a legal state');
      }),
      { numRuns: 12 }
    );
  });

  it('predicts a silent slot as repeat-previous and corrects it when the real sample lands', () => {
    const table = new InputTable(2);
    const sim = new LiveSimulation(liveEngine, MANIFEST, 2, table);
    for (let k = 0; k < 10; k += 1) {
      table.set(0, k, 256, false);
      table.set(1, k, 0, false);
    }
    sim.advanceTo(30);
    const x10 = sim.game.state.beavers[1]!.playerX;
    for (let k = 10; k < 20; k += 1) table.set(0, k, 256, false);
    sim.advanceTo(60);
    const predicted = sim.game.state.beavers[1]!.playerX;
    assert.ok(predicted > x10, 'still walking east while unheard');
    for (let k = 10; k < 20; k += 1) table.set(1, k, 256, false);
    sim.advanceTo(60);
    assert.equal(sim.rollbacks, 1);
    assert.equal(sim.game.state.beavers[1]!.playerX, x10, 'corrected: it stopped at sample 10');
    const frames = [0, 1].map((slot) => Array.from({ length: SAMPLES }, (_, k) => (k < 20 ? { sample: k, direction: slot === 1 && k < 10 ? 0 : 256, build: false } : null)));
    const replay = liveEngine.replayLiveMatch(MANIFEST, frames);
    assert.ok(replay.ok);
    const fresh = new LiveSimulation(liveEngine, MANIFEST, 2, (() => {
      const t = new InputTable(2);
      frames.forEach((list, slot) => list.forEach((f, k) => f && t.set(slot, k, f.direction, f.build)));
      return t;
    })());
    fresh.advanceTo(60);
    assert.equal(fresh.hash(), sim.hash(), 'the corrected state is the in-order state');
  });

  it('re-simulates a full 8-beaver minute in milliseconds', () => {
    const frames = expand(fc.sample(arbitraryMatch(8), { numRuns: 1, seed: 3 })[0]!);
    const table = new InputTable(8);
    frames.forEach((list, slot) => list.forEach((f, k) => f && table.set(slot, k, f.direction, f.build)));
    const sim = new LiveSimulation(liveEngine, MANIFEST, 8, table);
    sim.advanceTo(1800);
    const started = performance.now();
    table.set(3, 0, 64, true, true);
    sim.advanceTo(1800);
    const ms = performance.now() - started;
    assert.equal(sim.resimulated, 1800);
    assert.ok(ms < 250, `full re-simulation took ${ms.toFixed(1)} ms`);
  });
});

describe('live net: realtime, gaps and polling', () => {
  const join = {
    matchId: '1-0',
    dayKey: '2026-12-04',
    joinClosesAt: new Date(START - 3_000).toISOString(),
    startAt: new Date(START).toISOString(),
    finishAt: new Date(START + 60_000).toISOString(),
    resultAt: new Date(START + 61_000).toISOString(),
    serverNow: new Date(START).toISOString(),
    slot: 0,
    channel: 'bb_live_1_0',
    contentHash: 'x',
    rulesVersion: 'bb-live-1' as const,
    players: [
      { slot: 0, displayName: 'ann', isMe: true },
      { slot: 1, displayName: 'bob', isMe: false },
    ],
    guest: false,
  };
  /** A snapshot read well after the deadlines unless `serverNowMs` says otherwise. */
  const snapshotOf = (inputs: { slot: number; from: number; directions: (number | null)[]; builds: number[] }[], confirmedThrough: number, serverNowMs = START + 30_000) => ({
    ...join,
    serverNow: new Date(serverNowMs).toISOString(),
    phase: 'RUNNING' as const,
    inputs,
    confirmedThrough,
  });

  const rig = (connect: RealtimeConnector | null, snapshot = snapshotOf([], -1), fail = false) => {
    const timers: { fn: () => void; ms: number }[] = [];
    const polls: number[] = [];
    const statuses: string[] = [];
    let now = START + 1_000;
    const net = new LiveNet({
      api: {
        liveInputs: async (batch) => ({ accepted: batch.directions.map((_, i) => batch.from + i), late: [], serverNow: new Date(now).toISOString() }),
        liveMatch: async (_id, since) => {
          polls.push(since);
          if (fail) throw new Error('offline');
          return snapshot;
        },
      },
      clock: { now: () => now },
      join,
      connect,
      events: { status: (s) => statuses.push(s) },
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => undefined,
    });
    const run = async (): Promise<void> => {
      const timer = timers.shift();
      timer?.fn();
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { net, timers, polls, statuses, run, advance: (ms: number) => (now += ms) };
  };

  it('falls back to polling at once when realtime cannot connect', async () => {
    const r = rig(() => {
      throw new Error('invalid channel name');
    });
    r.net.start();
    assert.equal(r.timers[0]?.ms, 0, 'first poll right away');
    await r.run();
    assert.equal(r.polls.length, 1);
    assert.equal(r.net.netStatus, 'polling');
    assert.equal(r.timers.at(-1)?.ms, POLL_RECOVERY_MS, 'then every half second');
  });

  it('applies realtime inputs, and a gap in a slot’s samples triggers a poll from the first unknown sample', async () => {
    let deliver: ((m: LiveRealtimeMessage) => void) | null = null;
    const r = rig(({ onMessage, onConnect }) => {
      deliver = onMessage;
      onConnect();
      return { disconnect: () => undefined };
    });
    r.net.start();
    const table = new InputTable(2);
    r.net.attachMatch(table, new InputBatcher('1-0', START), 0);
    assert.equal(r.net.netStatus, 'live');
    deliver!({ t: 'inputs', slot: 1, from: 0, d: [0, 0], b: [] });
    assert.equal(table.cell(1, 1), 0);
    const before = r.timers.length;
    deliver!({ t: 'inputs', slot: 1, from: 5, d: [64], b: [] });
    assert.ok(table.hasGap());
    assert.equal(r.timers.at(-1)?.ms, 0, 'a missed message is fetched right away');
    assert.ok(r.timers.length > before);
    deliver!({ t: 'inputs', slot: 0, from: 0, d: [128], b: [] });
    assert.equal(table.cell(0, 0), 'unknown', 'our own samples are never taken from the relay');
  });

  it('takes the server’s values from a snapshot, but nulls only where the deadline has passed', () => {
    const r = rig(null);
    const table = new InputTable(2);
    r.net.attachMatch(table, new InputBatcher('1-0', START), 0);
    table.set(0, 3, 64, false);
    r.net.applySnapshot(snapshotOf([{ slot: 0, from: 0, directions: [0, null, 0, null, null], builds: [] }, { slot: 1, from: 0, directions: [null, 32, null, null, null], builds: [1] }], 2));
    assert.equal(table.cell(0, 1), 'missing', 'final and empty');
    assert.equal(table.cell(0, 3), 64, 'still ours to send: not overwritten');
    assert.deepEqual(table.sampleFor(1, 1), { sample: 1, direction: 32, build: true });
    assert.equal(table.cell(1, 4), 'unknown');
    assert.equal(table.confirmedBelow(), 3);
  });

  it('asks the server about our own samples whose answer was lost, instead of assuming they were dropped', async () => {
    const stored = snapshotOf([{ slot: 0, from: 2, directions: [64, null], builds: [] }], 3);
    const r = rig(null, stored);
    const table = new InputTable(2);
    const batcher = new InputBatcher('1-0', START);
    r.net.attachMatch(table, batcher, 0, { startAtMs: START, finishAtMs: START + 60_000 });
    for (const k of [2, 3]) {
      batcher.record(k, 64, false);
      table.set(0, k, 64, false);
    }
    // The request for 2..3 is lost after the server stored sample 2; both deadlines pass unanswered.
    const batch = batcher.take(START + 300)!;
    batcher.failed(batch);
    r.advance(START + sampleDeadline(0, 3) + 50 - (START + 1_000));
    r.net.flush();
    assert.deepEqual(r.net.uncertainOwn, [2, 3]);
    assert.equal(table.cell(0, 2), 64, 'kept as our best guess meanwhile');
    await r.net.poll();
    assert.equal(r.polls.at(-1), 0, 'the poll starts no later than the earliest uncertain sample');
    assert.equal(table.cell(0, 2), 64, 'the server holds it: it counts');
    assert.equal(table.cell(0, 3), 'missing', 'the server never got it: no input');
    assert.deepEqual(r.net.uncertainOwn, []);
  });

  it('counts an empty sample as final only a margin past its deadline, and a relay corrects one written off', () => {
    let deliver: ((m: LiveRealtimeMessage) => void) | null = null;
    const r = rig(({ onMessage, onConnect }) => {
      deliver = onMessage;
      onConnect();
      return { disconnect: () => undefined };
    });
    r.net.start();
    const table = new InputTable(2);
    r.net.attachMatch(table, new InputBatcher('1-0', START), 0, { startAtMs: START, finishAtMs: START + 60_000 });
    // Read 100 ms past sample 4's deadline: the server calls it final, but a write may still be landing.
    r.net.applySnapshot(snapshotOf([{ slot: 1, from: 0, directions: [0, 0, 0, 0, null], builds: [] }], 4, sampleDeadline(START, 4) + 100));
    assert.equal(table.cell(1, 4), 'unknown', 'not final yet');
    deliver!({ t: 'inputs', slot: 1, from: 4, d: [64], b: [] });
    assert.equal(table.cell(1, 4), 64, 'the stored value arrives');
    r.net.applySnapshot(snapshotOf([{ slot: 1, from: 5, directions: [null], builds: [] }], 5));
    assert.equal(table.cell(1, 5), 'missing');
    table.takeDirty();
    deliver!({ t: 'inputs', slot: 1, from: 5, d: [128], b: [] });
    assert.equal(table.cell(1, 5), 128, 'a relay is the server’s stored value: it corrects a written-off sample');
    assert.equal(table.takeDirty(), 5, 'and the simulation rolls back to it');
  });

  it('never writes off a sample before its final instant (D-042), ours after a late ack or another slot’s', async () => {
    const k = 7;
    const finalAt = sampleFinalAt(START, k);
    assert.equal(finalAt, sampleDeadline(START, k) + LIVE_RULES.commitMarginMs);
    assert.equal(lastFinalSample(START, finalAt), k - 1, 'not final at the instant itself');
    assert.equal(lastFinalSample(START, finalAt + 1), k, 'final just after it');

    const r = rig(null);
    const table = new InputTable(2);
    const batcher = new InputBatcher('1-0', START);
    r.net.attachMatch(table, batcher, 0, { startAtMs: START, finishAtMs: START + 60_000 });
    batcher.record(k, 64, false);
    table.set(0, k, 64, false);
    // The batch arrived in time but its commit was slow: the ack says late.
    const batch = batcher.take(START + k * 100 + 100)!;
    batcher.ack(batch, ack([], [k]));
    assert.equal(table.cell(0, k), 64, 'a late ack alone writes nothing off');
    // Snapshots read before the final instant, even ones claiming the sample is confirmed, change nothing.
    for (const at of [sampleDeadline(START, k) + 1, finalAt - 1, finalAt]) {
      r.net.applySnapshot(snapshotOf([{ slot: 0, from: k, directions: [null], builds: [] }, { slot: 1, from: k, directions: [null], builds: [] }], k, at));
      assert.equal(table.cell(0, k), 64, `ours still open at ${at - finalAt} ms`);
      assert.equal(table.cell(1, k), 'unknown', `theirs still open at ${at - finalAt} ms`);
    }
    r.net.applySnapshot(snapshotOf([{ slot: 0, from: k, directions: [null], builds: [] }, { slot: 1, from: k, directions: [null], builds: [] }], k, finalAt + 1));
    assert.equal(table.cell(0, k), 'missing', 'final and not stored: no input');
    assert.equal(table.cell(1, k), 'missing');
    assert.deepEqual(r.net.uncertainOwn, []);
  });

  it('shows reconnecting after repeated failures', async () => {
    const r = rig(null, snapshotOf([], -1), true);
    r.net.start();
    await r.run();
    await r.run();
    assert.equal(r.net.netStatus, 'reconnecting');
    assert.ok(r.statuses.includes('reconnecting'));
  });
});

describe('live build prompt', () => {
  it('says plainly when someone else is building the bridge in reach', () => {
    assert.deepEqual(buildHintLabel({ kind: 'taken' }), { label: 'Build', detail: 'Taken', said: 'Someone else is building this', icon: 'users' });
  });
});
