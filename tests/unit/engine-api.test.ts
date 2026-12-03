/**
 * The engine's public surface: exactly the EngineApi plus cloneGame,
 * checkInvariants and buildTarget; createGame's initial state; stepGame's
 * sample contract; hashing and cloning; replayRun's own frame validation;
 * and checkInvariants catching each kind of corrupted state.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalHash, canonicalJson, sha256Hex } from '../../src/shared/contracts/canonical.ts';
import type { EngineApi, InputSample } from '../../src/shared/contracts/engine.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import * as engine from '../../src/shared/game/index.ts';
import { Script, advance, cell, center, idleScript, loadM0, log, makeManifest } from '../fixtures/replays/support.ts';

const { checkInvariants, cloneGame, createGame, hashGameState, replayRun, stepGame, summarizeRun } = engine;

// Compile-time proof that the module satisfies the frozen contract.
const api: EngineApi = engine;

describe('engine exports', () => {
  it('exports exactly the EngineApi functions and the three helpers', () => {
    assert.deepEqual(Object.keys(engine).sort(), [
      'buildTarget',
      'checkInvariants',
      'cloneGame',
      'createGame',
      'hashGameState',
      'replayRun',
      'stepGame',
      'summarizeRun',
    ]);
    for (const name of ['createGame', 'stepGame', 'replayRun', 'summarizeRun', 'hashGameState'] as const) {
      assert.equal(typeof api[name], 'function');
    }
  });
});

describe('createGame', () => {
  it('builds the tick-0 state from the m0 fixture', () => {
    const manifest = loadM0();
    const game = createGame(manifest);
    const { state } = game;
    assert.equal(state.rulesVersion, 'bb-rules-1');
    assert.equal(state.contentHash, manifest.contentHash);
    assert.equal(state.tick, 0);
    assert.equal(state.finished, false);
    assert.deepEqual([state.playerX, state.playerY], [5632, 11776]);
    assert.equal(state.direction, 256);
    assert.equal(state.facing, 64);
    assert.equal(state.worldLogs.length, 27);
    assert.deepEqual(state.bridges, { 'bridge-mid': 'CLOSED' });
    assert.deepEqual([state.carried, state.banked, state.spent, state.construction, state.score], [[], [], [], null, 0]);
    assert.deepEqual(state.metrics, {
      pickups: 0,
      deposits: 0,
      bestHaul: 0,
      bridgesBuilt: 0,
      buildsStarted: 0,
      firstDepositTick: null,
    });
    assert.equal(game.context.blocked.length, 576);
    assert.equal(game.context.blocked[cell(11, 8)], 1, 'bridge cells start blocked');
    assert.equal(game.context.blocked[cell(6, 8)], 0, 'path is walkable');
    assert.equal(game.context.blocked[cell(0, 5)], 1, 'trees block');
    assert.equal(game.context.logPositions.get('log-01')?.x, 3584);
    assert.deepEqual(checkInvariants(game), []);
  });

  it('sorts world logs by ID regardless of manifest order', () => {
    const manifest = makeManifest({
      start: center(5, 5),
      logs: ['log-c', 'log-a', 'log-b'].map((id, i) => log(id, center(10 + i, 10))),
    });
    assert.deepEqual(createGame(manifest).state.worldLogs, ['log-a', 'log-b', 'log-c']);
  });

  it('throws on an unsupported rules version', () => {
    const manifest = { ...loadM0(), rulesVersion: 'bb-rules-0' } as unknown as DailyManifest;
    assert.throws(() => createGame(manifest), /Unsupported rules version/);
  });

  it('gives every game its own blocked map', () => {
    const manifest = loadM0();
    const a = createGame(manifest);
    const b = createGame(manifest);
    a.context.blocked[0] = 0;
    assert.equal(b.context.blocked[0], 1);
  });
});

describe('stepGame sample contract', () => {
  const game = () => createGame(makeManifest({ start: center(5, 5) }));

  it('requires the matching sample on every third tick', () => {
    assert.throws(() => stepGame(game(), null), /needs input sample 0/);
    assert.throws(() => stepGame(game(), { sample: 1, direction: 0, build: false }), /needs input sample 0/);
    const g = game();
    stepGame(g, { sample: 0, direction: 0, build: false });
    stepGame(g, null);
    stepGame(g, null);
    assert.throws(() => stepGame(g, null), /tick 3 needs input sample 1/);
  });

  it('rejects an invalid sample instead of guessing', () => {
    for (const bad of [
      { sample: 0, direction: 257, build: false },
      { sample: 0, direction: -1, build: false },
      { sample: 0, direction: 1.5, build: false },
      { sample: 0, direction: 0, build: 'yes' },
    ]) {
      assert.throws(() => stepGame(game(), bad as unknown as InputSample), /invalid/);
    }
  });

  it('stores a -0 direction as plain 0', () => {
    const g = game();
    stepGame(g, { sample: 0, direction: -0, build: false });
    assert.ok(Object.is(g.state.direction, 0) && Object.is(g.state.facing, 0));
    assert.equal(g.state.playerX, 5632 + 128);
  });

  it('ignores a sample passed on a tick that is not a sample tick', () => {
    const g = game();
    stepGame(g, { sample: 0, direction: Compass.E, build: false });
    stepGame(g, { sample: 9, direction: Compass.W, build: true });
    assert.equal(g.state.direction, Compass.E);
    assert.equal(g.state.playerX, 5632 + 256);
  });

  it('tracks facing as the last non-idle direction, starting south', () => {
    const g = game();
    const frames = new Script().idle().move(Compass.NE).idle().done();
    advance(g, frames, 3);
    assert.deepEqual([g.state.direction, g.state.facing], [256, 64]);
    advance(g, frames, 3);
    assert.deepEqual([g.state.direction, g.state.facing], [Compass.NE, Compass.NE]);
    advance(g, frames, 3);
    assert.deepEqual([g.state.direction, g.state.facing], [256, Compass.NE]);
  });

  it('finishes after exactly 1,800 ticks and then does nothing', () => {
    const g = game();
    const frames = idleScript();
    const events = advance(g, frames, 1799);
    assert.deepEqual(events, []);
    assert.equal(g.state.finished, false);
    assert.deepEqual(advance(g, frames, 1), [{ type: 'finished', tick: 1799, score: 0 }]);
    assert.equal(g.state.tick, 1800);
    const hash = hashGameState(g.state);
    assert.deepEqual(stepGame(g, null), []);
    assert.deepEqual(stepGame(g, { sample: 600, direction: 0, build: true }), []);
    assert.equal(hashGameState(g.state), hash);
  });
});

describe('hashing, summaries and cloning', () => {
  it('hashes the canonical JSON of the state', () => {
    const game = createGame(loadM0());
    assert.equal(hashGameState(game.state), canonicalHash(game.state));
    assert.match(hashGameState(game.state), /^[0-9a-f]{64}$/);
  });

  it('pins the m0 tick-0 canonical state and hash so the layout cannot drift silently', () => {
    const manifest = loadM0();
    const logs = Array.from({ length: 27 }, (_, i) => `"log-${String(i + 1).padStart(2, '0')}"`).join(',');
    const literal =
      '{"banked":[],"bridges":{"bridge-mid":"CLOSED"},"carried":[],"construction":null,' +
      `"contentHash":"${manifest.contentHash}","direction":256,"facing":64,"finished":false,` +
      '"metrics":{"bestHaul":0,"bridgesBuilt":0,"buildsStarted":0,"deposits":0,"firstDepositTick":null,"pickups":0},' +
      `"playerX":5632,"playerY":11776,"rulesVersion":"bb-rules-1","score":0,"spent":[],"tick":0,"worldLogs":[${logs}]}`;
    const state = createGame(manifest).state;
    assert.equal(canonicalJson(state), literal);
    assert.equal(hashGameState(state), sha256Hex(literal));
    assert.equal(hashGameState(state), '592478dc84eb7ebbb53312e98dd81f37fe0bbe1fc3ef06dfad96859141454dbf');
  });

  it('changes the hash when any part of the state changes', () => {
    const base = createGame(loadM0());
    const hash = hashGameState(base.state);
    const edits: ((game: ReturnType<typeof createGame>) => void)[] = [
      (g) => (g.state.playerX += 1),
      (g) => (g.state.facing = 0),
      (g) => g.state.carried.push(g.state.worldLogs.shift()!),
      (g) => (g.state.bridges['bridge-mid'] = 'OPEN'),
      (g) => (g.state.metrics.pickups = 1),
      (g) => (g.state.construction = { bridgeId: 'bridge-mid', ticksLeft: 15 }),
    ];
    for (const edit of edits) {
      const copy = cloneGame(base);
      edit(copy);
      assert.notEqual(hashGameState(copy.state), hash);
    }
    assert.equal(hashGameState(base.state), hash, 'edits to clones never touch the original');
  });

  it('clones deeply enough that the copy plays on independently', () => {
    const manifest = loadM0();
    const frames = new Script().move(Compass.N, 30).move(Compass.E, 30).done();
    const original = createGame(manifest);
    advance(original, frames, 300);
    const copy = cloneGame(original);
    assert.equal(hashGameState(copy.state), hashGameState(original.state));
    assert.notEqual(copy.context.blocked, original.context.blocked);
    advance(copy, frames, 600);
    assert.equal(original.state.tick, 300);
    advance(original, frames, 600);
    assert.equal(hashGameState(copy.state), hashGameState(original.state));
  });

  it('summarizes the state with its hash', () => {
    const game = createGame(loadM0());
    advance(game, idleScript(), 1800);
    const summary = summarizeRun(game);
    assert.deepEqual(summary, {
      rulesVersion: 'bb-rules-1',
      contentHash: game.state.contentHash,
      ticks: 1800,
      score: 0,
      bestHaul: 0,
      bridgesBuilt: 0,
      spentLogs: 0,
      deposits: 0,
      pickups: 0,
      firstDepositTick: null,
      finalStateHash: hashGameState(game.state),
    });
  });
});

describe('replayRun frame validation', () => {
  const manifest = loadM0();
  const frames = (): InputSample[] => idleScript();
  const invalid = (input: unknown, pattern: RegExp): void => {
    const result = replayRun(manifest, input as InputSample[]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'INPUT_INVALID');
      assert.match(result.message, pattern);
    }
  };

  it('accepts exactly 600 ordered valid samples', () => {
    const result = replayRun(manifest, frames());
    assert.ok(result.ok);
    assert.equal(result.summary.ticks, 1800);
    assert.equal(result.state.finished, true);
  });

  it('rejects the wrong number of samples', () => {
    invalid(frames().slice(0, 599), /Exactly 600 input samples are required, got 599/);
    invalid([...frames(), { sample: 600, direction: 256, build: false }], /got 601/);
    invalid([], /got 0/);
    invalid(null, /must be an array/);
    invalid({ length: 600 }, /must be an array/);
  });

  it('rejects missing, duplicated and out-of-order samples', () => {
    const duplicate = frames();
    duplicate[6] = { ...duplicate[5]! };
    invalid(duplicate, /sample 6 is missing, duplicated or out of order/);
    const swapped = frames();
    [swapped[10], swapped[11]] = [swapped[11]!, swapped[10]!];
    invalid(swapped, /sample 10/);
    const renumbered = frames().map((frame) => ({ ...frame, sample: frame.sample + 1 }));
    invalid(renumbered, /sample 0/);
    const sparse = frames();
    delete sparse[42];
    invalid(sparse, /sample 42 is missing/);
    const asString = frames() as unknown[];
    asString[3] = { sample: '3', direction: 256, build: false };
    invalid(asString, /sample 3/);
    const nullFrame = frames() as unknown[];
    nullFrame[7] = null;
    invalid(nullFrame, /sample 7 is missing/);
  });

  it('rejects directions outside 0..256 and non-integers', () => {
    for (const direction of [-1, 257, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
      const bad = frames() as unknown[];
      bad[12] = { sample: 12, direction, build: false };
      invalid(bad, /sample 12 direction/);
    }
  });

  it('rejects build flags that are not booleans', () => {
    for (const build of [1, 0, 'true', null, undefined]) {
      const bad = frames() as unknown[];
      bad[20] = { sample: 20, direction: 0, build };
      invalid(bad, /sample 20 build flag/);
    }
  });

  it('reports VERSION_MISMATCH for an unsupported rules version without throwing', () => {
    const result = replayRun({ ...manifest, rulesVersion: 'bb-rules-2' } as unknown as DailyManifest, frames());
    assert.deepEqual(result, {
      ok: false,
      reason: 'VERSION_MISMATCH',
      message: 'Unsupported rules version: bb-rules-2',
    });
  });
});

describe('checkInvariants', () => {
  const played = () => {
    // On the m0 map: walk north to the lodge path area, collecting nothing yet.
    const game = createGame(loadM0());
    advance(game, new Script().move(Compass.N, 4).done(), 12);
    return game;
  };

  it('passes on a fresh and a played game', () => {
    assert.deepEqual(checkInvariants(createGame(loadM0())), []);
    assert.deepEqual(checkInvariants(played()), []);
  });

  it('reports each kind of corruption', () => {
    const cases: [string, (game: ReturnType<typeof createGame>) => void, RegExp][] = [
      ['duplicate log', (g) => g.state.carried.push(g.state.worldLogs[0]!), /in both world and carried/],
      ['lost log', (g) => g.state.worldLogs.pop(), /in no collection/],
      ['unknown log', (g) => g.state.banked.push('log-99'), /unknown log log-99/],
      ['unsorted world', (g) => g.state.worldLogs.reverse(), /ascending ID order/],
      ['score', (g) => (g.state.score = 1), /score 1 differs from banked count 0/],
      [
        'over capacity',
        (g) => g.state.carried.push(...g.state.worldLogs.splice(0, 13)),
        /carried 13 exceeds capacity 12/,
      ],
      ['free bridge', (g) => (g.state.bridges['bridge-mid'] = 'OPEN'), /spent 0 logs but built bridges cost 3/],
      [
        'double charge',
        (g) => {
          g.state.spent.push(...g.state.worldLogs.splice(0, 6));
          g.state.bridges['bridge-mid'] = 'BUILDING';
          g.state.construction = { bridgeId: 'bridge-mid', ticksLeft: 4 };
        },
        /spent 6 logs but built bridges cost 3/,
      ],
      ['inside water', (g) => (g.state.playerX = 11 * 1024), /overlaps blocked terrain/],
      ['outside world', (g) => (g.state.playerX = 100), /not inside the world/],
      ['stale blocked map', (g) => (g.context.blocked[cell(11, 8)] = 0), /blocked tiles disagree/],
      ['clock', (g) => (g.state.finished = true), /finished is true at tick 12/],
      ['construction', (g) => (g.state.construction = { bridgeId: 'bridge-mid', ticksLeft: 3 }), /disagrees with BUILDING/],
    ];
    for (const [name, corrupt, pattern] of cases) {
      const game = played();
      corrupt(game);
      assert.match(checkInvariants(game).join('\n'), pattern, name);
    }
  });

  it('reports history violations against the previous state', () => {
    const before = createGame(makeManifest({ start: center(5, 5), lodge: center(5, 5), logs: [log('log-a', center(5, 5))] }));
    advance(before, new Script().done(), 1);
    assert.equal(before.state.score, 1);
    const after = cloneGame(before);
    advance(after, new Script().done(), 1);
    assert.deepEqual(checkInvariants(after, before.state), []);
    after.state.score = 0;
    after.state.worldLogs.push(after.state.banked.pop()!);
    after.state.metrics.deposits = 0;
    after.state.metrics.firstDepositTick = null;
    const problems = checkInvariants(after, before.state).join('\n');
    assert.match(problems, /score decreased from 1 to 0/);
    assert.match(problems, /respawned/);
    assert.match(problems, /banked logs were removed/);
    assert.match(problems, /metric deposits decreased/);
  });
});
