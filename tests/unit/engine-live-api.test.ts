/**
 * The live engine's surface and determinism: exactly the LiveEngineApi plus
 * cloneLiveGame, checkLiveInvariants and liveBuildTarget; construction errors; the step
 * contract; replayLiveMatch's own input validation; hashing and cloning;
 * client-style rollback with late inputs; determinism for every slot count;
 * invariant detection; and replay time for 8 busy players.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { LiveEngineApi, LiveGame } from '../../src/shared/contracts/live.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import * as live from '../../src/shared/game/live/index.ts';
import { SAMPLES, Script, TICKS, busyScript, center, loadM0, log, makeManifest } from '../fixtures/replays/support.ts';
import { absent, liveAdvance, liveAdvanceTo, type SlotFrames } from '../fixtures/replays-live/support.ts';

const { checkLiveInvariants, cloneLiveGame, createLiveGame, hashLiveState, replayLiveMatch, stepLiveGame } = live;

// Compile-time proof that the module satisfies the frozen C7 contract.
const api: LiveEngineApi = live;

/** Busy frames for `players` slots, with some samples missing (null). */
const busyMatch = (players: number, seed = 1): (InputSample | null)[][] =>
  Array.from({ length: players }, (_, slot) =>
    busyScript(seed * 100 + slot).map((frame, i) => ((i * 7 + slot * 13) % 23 === 0 ? null : frame))
  );

describe('live engine exports', () => {
  it('exports exactly the LiveEngineApi, cloneLiveGame, checkLiveInvariants and liveBuildTarget', () => {
    assert.deepEqual(Object.keys(live).sort(), [
      'checkLiveInvariants',
      'cloneLiveGame',
      'createLiveGame',
      'hashLiveState',
      'liveBuildTarget',
      'replayLiveMatch',
      'stepLiveGame',
    ]);
    for (const name of ['createLiveGame', 'stepLiveGame', 'replayLiveMatch', 'hashLiveState'] as const) {
      assert.equal(typeof api[name], 'function');
    }
  });
});

describe('createLiveGame', () => {
  it('builds the tick-0 match', () => {
    const manifest = loadM0();
    const game = createLiveGame(manifest, 3);
    assert.equal(game.players, 3);
    assert.equal(game.state.rulesVersion, 'bb-live-1');
    assert.equal(game.state.contentHash, manifest.contentHash);
    assert.deepEqual([game.state.tick, game.state.finished, game.state.spent, game.state.bridgeBuilders], [0, false, [], {}]);
    assert.deepEqual(game.state.bridges, { 'bridge-mid': 'CLOSED' });
    assert.equal(game.state.worldLogs.length, 27);
    assert.ok(game.state.worldLogs.every((l) => l.lockedUntil === 0));
    for (const beaver of game.state.beavers) {
      assert.deepEqual(
        [beaver.direction, beaver.facing, beaver.carried, beaver.banked, beaver.score, beaver.construction, beaver.bumpCooldown],
        [256, 64, [], [], 0, null, 0]
      );
    }
    assert.deepEqual(checkLiveInvariants(game), []);
  });

  it('rejects bad player counts and maps that are not bb-rules-1', () => {
    const manifest = loadM0();
    for (const players of [0, 9, 1.5, -1]) assert.throws(() => createLiveGame(manifest, players), /1-8 players/);
    const other = { ...manifest, rulesVersion: 'bb-rules-2' } as unknown as DailyManifest;
    assert.throws(() => createLiveGame(other, 2), /plays bb-rules-1 maps/);
  });
});

describe('stepLiveGame contract', () => {
  it('requires a sample with the right index when one is given', () => {
    const game = createLiveGame(loadM0(), 2);
    assert.throws(() => stepLiveGame(game, [{ sample: 1, direction: 0, build: false }, null]), /slot 0 needs a valid input sample 0/);
    assert.throws(() => stepLiveGame(game, [null, { sample: 0, direction: 300, build: false }]), /slot 1/);
    assert.throws(() => stepLiveGame(game, [null, null, null]), /3 samples for 2 beavers/);
    assert.equal(game.state.tick, 0, 'a rejected step changes nothing');
  });

  it('treats missing entries as null and ignores samples between sample ticks', () => {
    const a = createLiveGame(loadM0(), 2);
    const b = createLiveGame(loadM0(), 2);
    stepLiveGame(a, [{ sample: 0, direction: Compass.N, build: false }]);
    stepLiveGame(b, [{ sample: 0, direction: Compass.N, build: false }, null]);
    stepLiveGame(a, [{ sample: 7, direction: Compass.S, build: true }, { sample: 7, direction: 0, build: true }]);
    stepLiveGame(b, []);
    assert.equal(hashLiveState(a.state), hashLiveState(b.state));
  });

  it('finishes after exactly 1,800 ticks with every score, then does nothing', () => {
    const game = createLiveGame(loadM0(), 3);
    const events = liveAdvance(game, [absent(), absent(), absent()], 5000);
    assert.equal(game.state.tick, TICKS);
    assert.deepEqual(events, [{ type: 'finished', tick: 1799, scores: [0, 0, 0] }]);
    const hash = hashLiveState(game.state);
    assert.deepEqual(stepLiveGame(game, [{ sample: 600, direction: 0, build: true }, null, null]), []);
    assert.equal(hashLiveState(game.state), hash);
  });
});

describe('replayLiveMatch validation', () => {
  const manifest = loadM0();
  const invalid = (frames: unknown, pattern: RegExp): void => {
    const result = replayLiveMatch(manifest, frames as InputSample[][]);
    assert.equal(result.ok, false, String(pattern));
    if (!result.ok) {
      assert.equal(result.reason, 'INPUT_INVALID');
      assert.match(result.message, pattern);
    }
  };

  it('accepts 1 to 8 slots of 600 samples or nulls', () => {
    for (const players of [1, 2, 8]) {
      const result = replayLiveMatch(manifest, busyMatch(players));
      assert.ok(result.ok);
      assert.equal(result.summaries.length, players);
      assert.equal(result.finalStateHash, hashLiveState(result.state));
    }
  });

  it('rejects the wrong number of slots or samples', () => {
    invalid(null, /array of slots/);
    invalid([], /1-8 slots, got 0/);
    invalid(busyMatch(9), /1-8 slots, got 9/);
    invalid([busyScript(1), 'nope'], /Slot 1 frames must be an array/);
    invalid([busyScript(1).slice(0, 599)], /Slot 0 needs exactly 600 entries, got 599/);
    invalid([busyScript(1), [...busyScript(2), null]], /Slot 1 needs exactly 600 entries, got 601/);
  });

  it('rejects malformed, misnumbered or out-of-range samples', () => {
    const at = (slot: number, index: number, value: unknown): unknown[][] => {
      const frames: unknown[][] = busyMatch(2);
      frames[slot]![index] = value;
      return frames;
    };
    const holey: unknown[][] = busyMatch(2);
    delete holey[1]![9];
    invalid(holey, /Slot 1 sample 9 must be an object or null/);
    invalid(at(0, 3, undefined), /Slot 0 sample 3 must be an object or null/);
    invalid(at(0, 4, { sample: 5, direction: 0, build: false }), /Slot 0 sample 4 is missing, duplicated or out of order/);
    invalid(at(1, 5, { sample: 5, direction: 257, build: false }), /Slot 1 sample 5 direction/);
    invalid(at(1, 6, { sample: 6, direction: 1.5, build: false }), /Slot 1 sample 6 direction/);
    invalid(at(0, 7, { sample: 7, direction: 0, build: 'yes' }), /Slot 0 sample 7 build flag/);
    invalid(at(0, 8, [8, 0, false]), /Slot 0 sample 8 must be an object or null/);
  });

  it('reports VERSION_MISMATCH for a map that is not bb-rules-1', () => {
    const result = replayLiveMatch({ ...manifest, rulesVersion: 'bb-rules-9' } as unknown as DailyManifest, busyMatch(2));
    assert.deepEqual(result, { ok: false, reason: 'VERSION_MISMATCH', message: 'bb-live-1 plays bb-rules-1 maps, not bb-rules-9' });
  });
});

describe('hashing, cloning and rollback', () => {
  it('hashes the canonical JSON of the live state', () => {
    const state = createLiveGame(loadM0(), 4).state;
    assert.equal(hashLiveState(state), canonicalHash(state));
  });

  it('clones deeply: the copy plays on without touching the original', () => {
    const frames = busyMatch(4);
    const game = createLiveGame(loadM0(), 4);
    liveAdvanceTo(game, frames, 600);
    const copy = cloneLiveGame(game);
    const before = hashLiveState(game.state);
    assert.equal(hashLiveState(copy.state), before);
    assert.notEqual(copy.blocked, game.blocked);
    liveAdvanceTo(copy, frames, TICKS);
    assert.equal(hashLiveState(game.state), before);
    liveAdvanceTo(game, frames, TICKS);
    assert.equal(hashLiveState(copy.state), hashLiveState(game.state));
  });

  it('rolls back to a snapshot and re-runs late inputs to the authoritative result', () => {
    // A client plays slot 0 locally and predicts the other slots as null
    // (repeat) until their real samples arrive 4-9 samples late. On every
    // arrival that differs from the prediction it rewinds to the snapshot
    // before that sample and re-simulates, re-taking each snapshot.
    const manifest = loadM0();
    const truth = busyMatch(4, 3);
    const known: (InputSample | null)[][] = [truth[0]!.slice(), absent(), absent(), absent()];
    let game = createLiveGame(manifest, 4);
    const snapshots: LiveGame[] = [];
    const simulate = (from: number, to: number): void => {
      game = cloneLiveGame(snapshots[from]!);
      for (let s = from; s < to; s += 1) {
        snapshots[s] = cloneLiveGame(game);
        liveAdvanceTo(game, known, (s + 1) * 3);
      }
    };
    const receive = (slot: number, sample: number, value: InputSample | null): number => {
      const changed = canonicalHash(known[slot]![sample]) !== canonicalHash(value);
      known[slot]![sample] = value;
      return changed ? sample : Infinity;
    };
    let rollbacks = 0;
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      snapshots[sample] = cloneLiveGame(game);
      liveAdvanceTo(game, known, (sample + 1) * 3);
      let earliest = Infinity;
      for (let slot = 1; slot < 4; slot += 1) {
        const late = sample - (4 + ((sample + slot) % 6));
        if (late >= 0) earliest = Math.min(earliest, receive(slot, late, truth[slot]![late]!));
      }
      if (earliest !== Infinity) {
        rollbacks += 1;
        simulate(earliest, sample + 1);
      }
    }
    // The last samples arrive after the round ends.
    let earliest = Infinity;
    for (let slot = 1; slot < 4; slot += 1) {
      for (let sample = 0; sample < SAMPLES; sample += 1) earliest = Math.min(earliest, receive(slot, sample, truth[slot]![sample]!));
    }
    if (earliest !== Infinity) simulate(earliest, SAMPLES);
    const authoritative = replayLiveMatch(manifest, truth);
    assert.ok(authoritative.ok);
    assert.ok(rollbacks > 100, `${rollbacks} rollbacks`);
    assert.equal(game.state.tick, TICKS);
    assert.equal(hashLiveState(game.state), authoritative.finalStateHash);
  });
});

describe('determinism across slot counts', () => {
  it('replays every slot count from 1 to 8 identically, matching incremental play', () => {
    const hashes = new Set<string>();
    for (let players = 1; players <= 8; players += 1) {
      const frames = busyMatch(players, 5);
      const first = replayLiveMatch(loadM0(), frames);
      const second = replayLiveMatch(loadM0(), frames);
      assert.ok(first.ok && second.ok);
      assert.equal(first.finalStateHash, second.finalStateHash);
      const game = createLiveGame(loadM0(), players);
      liveAdvance(game, frames, TICKS);
      assert.equal(hashLiveState(game.state), first.finalStateHash);
      hashes.add(first.finalStateHash);
    }
    assert.equal(hashes.size, 8);
  });

  it('gives a beaver the same game whatever the number of others it never touches', () => {
    // Others spawn east, south and west of slot 0 and stay idle; slot 0 heads
    // straight north (up to 7 players, nobody spawns there) for a log and banks it.
    const manifest = makeManifest({ start: center(12, 20), lodge: center(12, 4), logs: [log('log-north', center(12, 8))] });
    const route = new Script().move(Compass.N, 50).done();
    let reference: unknown = null;
    for (let players = 1; players <= 7; players += 1) {
      const frames: SlotFrames[] = [route, ...Array.from({ length: players - 1 }, () => absent())];
      const game = createLiveGame(manifest, players);
      const trace: number[] = [];
      for (let tick = 0; tick < TICKS; tick += 1) {
        liveAdvance(game, frames, 1);
        trace.push(game.state.beavers[0]!.playerY);
      }
      const result = replayLiveMatch(manifest, frames);
      assert.ok(result.ok);
      const mine = { trace, summary: result.summaries[0] };
      if (reference === null) reference = mine;
      else assert.deepEqual(mine, reference, `${players} players`);
    }
    assert.equal((reference as { summary: { score: number } }).summary.score, 1);
  });
});

describe('checkLiveInvariants', () => {
  const played = () => {
    const game = createLiveGame(loadM0(), 3);
    liveAdvanceTo(game, busyMatch(3), 300);
    return game;
  };

  it('passes on a fresh and a played match', () => {
    assert.deepEqual(checkLiveInvariants(createLiveGame(loadM0(), 8)), []);
    assert.deepEqual(checkLiveInvariants(played()), []);
  });

  it('reports each kind of corruption', () => {
    const cases: [string, (game: LiveGame) => void, RegExp][] = [
      ['duplicate', (g) => g.state.beavers[1]!.carried.push(g.state.worldLogs[0]!.id), /in both the ground and slot 1's train/],
      ['lost', (g) => g.state.worldLogs.pop(), /is nowhere/],
      ['score', (g) => (g.state.beavers[2]!.score += 1), /slot 2 score/],
      ['capacity', (g) => g.state.beavers[0]!.carried.push(...g.state.worldLogs.splice(0, 13).map((l) => l.id)), /slot 0 carries 1[3-9] logs/],
      ['free bridge', (g) => (g.state.bridges['bridge-mid'] = 'OPEN'), /spent 0 logs but started bridges cost 3/],
      ['inside water', (g) => (g.state.beavers[1]!.playerX = 11 * 1024), /slot 1 .* overlaps blocked terrain/],
      ['moved log', (g) => (g.state.worldLogs[0]!.x += 1), /moved without being scattered/],
      [
        'bad scatter',
        (g) => {
          const lodge = g.manifest.lodge;
          Object.assign(g.state.worldLogs[0]!, { x: lodge.positionX, y: lodge.positionY, lockedUntil: g.state.tick });
        },
        /lies in the bank zone/,
      ],
      ['cooldown', (g) => (g.state.beavers[0]!.bumpCooldown = 30), /bumpCooldown 30/],
      ['stale blocked map', (g) => (g.blocked[8 * 24 + 11] = 0), /blocked tiles disagree/],
    ];
    for (const [name, corrupt, pattern] of cases) {
      const game = played();
      corrupt(game);
      assert.match(checkLiveInvariants(game).join('\n'), pattern, name);
    }
  });
});

describe('live replay performance', () => {
  it('replays 8 busy players far under the 50 ms target', () => {
    // CPU time, not wall time: the test runner runs files in parallel, so
    // wall time measures contention. Median of 25 replays.
    const manifest = loadM0();
    const frames = busyMatch(8, 9);
    const times: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const started = process.cpuUsage();
      assert.ok(replayLiveMatch(manifest, frames).ok);
      const used = process.cpuUsage(started);
      times.push((used.user + used.system) / 1000);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;
    assert.ok(median < 50, `median ${median.toFixed(2)} ms of CPU`);
  });
});
