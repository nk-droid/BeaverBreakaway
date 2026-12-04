import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  IllegalTransition,
  LIVE_EDGES,
  RETURN_EDGES,
  SCREENS,
  SPEC_EDGES,
  ScreenMachine,
  TRANSITIONS,
  canTransition,
  type Screen,
} from '../../src/client/shell/machine.ts';

type Payloads = Record<Screen, string>;

const edgesOf = (table: Readonly<Partial<Record<Screen, readonly Screen[]>>>): Set<string> =>
  new Set(Object.entries(table).flatMap(([from, tos]) => (tos ?? []).map((to) => `${from}->${to}`)));

/** The arrows of the stateDiagram in GAMEPLAY.md "Screen state machine". */
const specDiagramEdges = (): Set<string> => {
  const text = readFileSync(new URL('../../docs/spec/GAMEPLAY.md', import.meta.url), 'utf8');
  const section = text.slice(text.indexOf('## Screen state machine'));
  const block = /```mermaid\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
  const edges = new Set<string>();
  for (const line of block.split('\n')) {
    const match = /^\s*(\[\*\]|\w+)\s*-->\s*(\w+)\s*$/.exec(line);
    if (match && match[1] !== '[*]') edges.add(`${match[1]}->${match[2]}`);
  }
  return edges;
};

describe('screen state machine', () => {
  it('encodes exactly the spec diagram', () => {
    const spec = specDiagramEdges();
    assert.ok(spec.size >= 17, 'diagram parsed');
    assert.deepEqual([...edgesOf(SPEC_EDGES)].sort(), [...spec].sort());
  });

  it('names every screen the spec diagram names', () => {
    const named = new Set([...specDiagramEdges()].flatMap((edge) => edge.split('->')));
    named.add('Loading');
    for (const screen of named) assert.ok((SCREENS as readonly string[]).includes(screen), screen);
    assert.equal(SCREENS.length, 16);
  });

  it('adds return edges only out of screens the diagram leaves as dead ends', () => {
    for (const from of Object.keys(RETURN_EDGES) as Screen[]) {
      assert.equal(SPEC_EDGES[from], undefined, `${from} already has spec exits`);
    }
    for (const edge of edgesOf(RETURN_EDGES)) assert.ok(!specDiagramEdges().has(edge));
  });

  it('keeps every live edge (D-037) touching a live screen', () => {
    const live = new Set(['Lobby', 'LivePlaying', 'LiveResults']);
    for (const edge of edgesOf(LIVE_EDGES)) {
      const [from, to] = edge.split('->');
      assert.ok(live.has(from!) || live.has(to!), edge);
      assert.ok(!specDiagramEdges().has(edge));
    }
  });

  it('walks a live race and joins the next round from the results', () => {
    const machine = new ScreenMachine<Payloads>('boot');
    for (const screen of ['Launch', 'Lobby', 'LivePlaying', 'LiveResults', 'Lobby', 'Launch'] as Screen[]) machine.go(screen, screen);
    assert.ok(!machine.can('LivePlaying'), 'only through the lobby');
  });

  it('leaves no dead ends and reaches every screen from Loading', () => {
    for (const screen of SCREENS) assert.ok(TRANSITIONS[screen].length > 0, `${screen} has an exit`);
    const seen = new Set<Screen>(['Loading']);
    const queue: Screen[] = ['Loading'];
    while (queue.length > 0) {
      const next = queue.shift() as Screen;
      for (const to of TRANSITIONS[next]) {
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    assert.equal(seen.size, SCREENS.length);
  });

  it('agrees with the transition table for every pair', () => {
    const legal = new Set([...edgesOf(SPEC_EDGES), ...edgesOf(RETURN_EDGES), ...edgesOf(LIVE_EDGES)]);
    for (const from of SCREENS) {
      for (const to of SCREENS) assert.equal(canTransition(from, to), legal.has(`${from}->${to}`), `${from}->${to}`);
    }
  });

  it('walks the ranked happy path with a submission retry', () => {
    const machine = new ScreenMachine<Payloads>('boot');
    const path: Screen[] = [
      'Launch', 'Starting', 'Countdown', 'Playing', 'ResultsLocal', 'Submitting', 'SubmissionRetry',
      'Submitting', 'ResultsVerified', 'Leaderboard', 'Launch',
    ];
    for (const screen of path) machine.go(screen, screen.toLowerCase());
    assert.equal(machine.screen, 'Launch');
    assert.deepEqual(machine.trail, ['Loading', ...path]);
  });

  it('walks the practice and failure paths', () => {
    const machine = new ScreenMachine<Payloads>('boot');
    for (const screen of ['Launch', 'Help', 'Launch', 'Starting', 'Countdown', 'Playing', 'ResultsLocal', 'Launch'] as Screen[]) {
      machine.go(screen, '');
    }
    for (const screen of ['Starting', 'RecoverableError', 'Launch', 'Starting', 'Countdown', 'Playing', 'ResultsLocal',
      'Submitting', 'SubmissionRetry', 'ResultsUnranked', 'Launch'] as Screen[]) {
      machine.go(screen, '');
    }
    const boot = new ScreenMachine<Payloads>('boot');
    boot.go('RecoverableError', 'bootstrap failed');
    boot.go('Loading', 'retry');
    assert.equal(boot.screen, 'Loading');
  });

  it('rejects illegal transitions and keeps its state', () => {
    const illegal: [Screen[], Screen][] = [
      [[], 'Playing'],
      [[], 'Help'],
      [['Launch'], 'Playing'],
      [['Launch'], 'ResultsVerified'],
      [['Launch', 'Starting', 'Countdown'], 'Launch'],
      [['Launch', 'Starting', 'Countdown', 'Playing'], 'Launch'],
      [['Launch', 'Starting', 'Countdown', 'Playing', 'ResultsLocal', 'Submitting'], 'Launch'],
      [['Launch', 'Starting', 'Countdown', 'Playing', 'ResultsLocal'], 'ResultsVerified'],
      [['Launch', 'Help'], 'Starting'],
      [['Launch', 'Leaderboard'], 'Starting'],
    ];
    for (const [setup, to] of illegal) {
      const machine = new ScreenMachine<Payloads>('boot');
      for (const screen of setup) machine.go(screen, '');
      const before = machine.screen;
      assert.throws(() => machine.go(to, ''), (error: unknown) => {
        assert.ok(error instanceof IllegalTransition);
        assert.equal(error.from, before);
        assert.equal(error.to, to);
        return true;
      });
      assert.equal(machine.screen, before);
      assert.equal(machine.tryGo(to, ''), false);
      assert.equal(machine.screen, before);
    }
  });

  it('notifies listeners with the previous screen and payload', () => {
    const machine = new ScreenMachine<Payloads>('boot');
    const seen: string[] = [];
    const off = machine.subscribe((change) => seen.push(`${change.from}->${change.to}:${change.payload}`));
    machine.go('Launch', 'card');
    machine.go('Help', 'steps');
    off();
    machine.go('Launch', 'again');
    assert.deepEqual(seen, ['Loading->Launch:card', 'Launch->Help:steps']);
    assert.equal(machine.payload, 'again');
  });

  it('refuses re-entrant transitions from inside a listener', () => {
    const machine = new ScreenMachine<Payloads>('boot');
    let inner: unknown = null;
    machine.subscribe((change) => {
      if (change.to === 'Launch') {
        try {
          machine.go('Help', '');
        } catch (error) {
          inner = error;
        }
        assert.equal(machine.tryGo('Help', ''), false);
      }
    });
    machine.go('Launch', '');
    assert.ok(inner instanceof Error);
    assert.equal(machine.screen, 'Launch');
  });
});
