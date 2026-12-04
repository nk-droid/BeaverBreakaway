import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { HOARD_ROUTE, SHORTCUT_ROUTE, createAutopilot, type RouteStep } from '../../src/client/game/autopilot.ts';
import { RoundDriver } from '../../src/client/game/driver.ts';
import { formatClock, resultDetails } from '../../src/client/shell/results-model.ts';
import { pickedLogs, routeArt, traceRoute } from '../../src/client/shell/route.ts';
import type { GameSession, LocalRunResult, ResultsModel } from '../../src/client/shell/session.ts';
import type { VerifiedReceipt } from '../../src/shared/contracts/api.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';

const manifest = JSON.parse(readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;

/** A real transcript from the autopilot, played for `ms` of the minute. */
const play = (route: readonly RouteStep[], ms = 60_000) => {
  let driver: RoundDriver | null = null;
  driver = new RoundDriver({ manifest, mode: 'practice', startAtMs: 0, input: createAutopilot(route, () => (driver as RoundDriver).game) });
  for (let t = 0; t <= ms; t += 1000 / 30) driver.advance(t);
  driver.advance(ms);
  if (ms < 60_000) driver.end();
  return { frames: driver.frames.slice(), summary: driver.summary() };
};

const local = (run: ReturnType<typeof play>, endedEarly = false): LocalRunResult => ({
  session: { mode: 'practice', manifest } as unknown as GameSession,
  frames: run.frames,
  summary: run.summary,
  endedEarly,
});

const full = play(SHORTCUT_ROUTE);
const hoard = play(HOARD_ROUTE);

describe('results details from the engine replay', () => {
  it('traces every tick with the load carried, the banked score and the facing', () => {
    const trace = traceRoute(manifest, full.frames);
    assert.equal(trace.ticks, 1800);
    assert.equal(trace.x.length, 1800);
    assert.equal(trace.score[1799], full.summary.score, 'the banked score at the bell is the summary score');
    assert.equal(trace.pickups.length, full.summary.pickups);
    assert.equal(trace.deposits.length, full.summary.deposits);
    for (const d of trace.deposits) assert.equal(trace.carried[d.tick], 0, 'a deposit empties the train');
    assert.ok(trace.carried.some((c) => c > 0));
    assert.deepEqual(trace.opens.map((o) => o.bridgeId), ['bridge-mid']);
    assert.ok(trace.builds[0]!.tick < trace.opens[0]!.tick, 'the build starts before the bridge opens');
    assert.equal(trace.opens[0]!.tick - trace.builds[0]!.tick, 15, 'the 15-tick build');
    assert.equal(trace.carriedAtEnd, full.summary.pickups - full.summary.score - full.summary.spentLogs);
    assert.equal(pickedLogs(trace).size, full.summary.pickups);
  });

  it('shapes the route for the map: loads per sample, markers, and the beaver where it ended', () => {
    const trace = traceRoute(manifest, full.frames);
    const art = routeArt(trace);
    assert.deepEqual(art.start, { x: manifest.playerStart.positionX, y: manifest.playerStart.positionY });
    assert.deepEqual(art.finish, { x: trace.x[1799], y: trace.y[1799], facing: trace.facing[1799] });
    assert.equal(art.deposits.reduce((n, d) => n + d.count, 0), full.summary.score);
    assert.equal(art.builds.length, 1);
    assert.ok(art.samples.length > 500 && art.samples.some((s) => s.carried > 0) && art.samples.some((s) => s.carried === 0));
  });

  it('fills the cards and the minute from the summary and the trace', () => {
    const model: ResultsModel = { screen: 'ResultsLocal', result: local(full) };
    const d = resultDetails(model, traceRoute(manifest, full.frames));
    assert.equal(d.score, full.summary.score);
    assert.equal(d.bestHaul, full.summary.bestHaul);
    assert.equal(d.trips, full.summary.deposits);
    assert.equal(d.bridgesBuilt, 1);
    assert.equal(d.logsSpent, 3);
    assert.equal(d.collected, full.summary.pickups);
    assert.equal(d.totalLogs, manifest.logs.length);
    assert.equal(d.firstDepositMs, Math.round(((full.summary.firstDepositTick ?? 0) + 1) * (1000 / 30)));
    assert.equal(d.timeline.deposits.length, full.summary.deposits);
    assert.equal(d.timeline.deposits.reduce((n, x) => n + x.count, 0), full.summary.score);
    assert.ok(d.timeline.deposits.every((x, i, all) => i === 0 || x.atMs >= all[i - 1]!.atMs), 'in time order');
    assert.equal(d.timeline.builds.length, 1);
    assert.equal(d.timeline.durationMs, 60_000);
  });

  it('says honestly when logs were still carried at the bell, or when the round ended', () => {
    const trace = traceRoute(manifest, hoard.frames);
    assert.ok(trace.carriedAtEnd > 0, 'the hoard route never banks');
    const bell = resultDetails({ screen: 'ResultsLocal', result: local(hoard) }, trace);
    assert.equal(bell.carriedNote, `${trace.carriedAtEnd} logs were still on your back when time ran out`);
    assert.equal(bell.score, 0);
    assert.equal(bell.firstDepositMs, null);
    const early = play(SHORTCUT_ROUTE, 9_000);
    const earlyTrace = traceRoute(manifest, early.frames);
    const ended = resultDetails({ screen: 'ResultsLocal', result: local(early, true) }, earlyTrace);
    if (earlyTrace.carriedAtEnd > 0) assert.match(ended.carriedNote ?? '', /when the round ended$/);
    const one = resultDetails({ screen: 'ResultsLocal', result: local(hoard) }, { ...trace, carriedAtEnd: 1 });
    assert.equal(one.carriedNote, '1 log was still on your back when time ran out');
    const none = resultDetails({ screen: 'ResultsLocal', result: local(full) }, { ...traceRoute(manifest, full.frames), carriedAtEnd: 0 });
    assert.equal(none.carriedNote, null);
  });

  it('takes the score, best haul and bridges from the receipt when verified, the rest from the replay', () => {
    const receipt: VerifiedReceipt = {
      runId: 'run00000000000000000042',
      challengeId: manifest.challengeId,
      score: full.summary.score,
      bestHaul: full.summary.bestHaul,
      bridgesBuilt: 1,
      spentLogs: 3,
      finalStateHash: 'f'.repeat(64),
      inputHash: 'e'.repeat(64),
      acceptedAt: '2026-12-04T10:01:05.000Z',
      personalBest: full.summary.score,
      improved: true,
    };
    const model: ResultsModel = { screen: 'ResultsVerified', result: { ...local(full), session: { mode: 'ranked', manifest } as unknown as GameSession }, receipt };
    const d = resultDetails(model, traceRoute(manifest, full.frames));
    assert.equal(d.score, receipt.score);
    assert.equal(d.trips, full.summary.deposits);
  });

  it('writes round times as m:ss', () => {
    assert.equal(formatClock(4_000), '0:04');
    assert.equal(formatClock(59_600), '1:00');
    assert.equal(formatClock(61_000), '1:01');
    assert.equal(formatClock(-5), '0:00');
  });
});
