import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import {
  LIVE_RULES,
  LiveKeys,
  type LiveInputAck,
  type LiveJoinResponse,
  type LiveResultResponse,
  type LiveSlotSummary,
} from '../../src/shared/contracts/live.ts';
import { Keys } from '../../src/shared/contracts/storage.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { replayLiveMatch } from '../../src/shared/game/live/index.ts';
import { createApp } from '../../src/server/app.ts';
import { runWatchdog } from '../../src/server/jobs/watchdog.ts';
import { checkRankingInvariants } from '../../src/server/services/ranking.ts';
import { decodeLiveRuns, type LiveRun } from '../fixtures/replays-live/support.ts';
import { TODAY, call, world, type World } from './ranking-support.ts';

/**
 * Live matches scored by the real shared bb-live-1 engine (no stub): two
 * seats play golden-fixture transcripts through the HTTP routes, sample by
 * sample within their deadlines, and the server's stored standings must
 * equal a direct replayLiveMatch of the same frames on the stored manifest.
 */

type LiveGolden = { name: string; players: number; frames: LiveRun[][]; expectedSummaries: LiveSlotSummary[] };

const golden = (name: string): LiveGolden =>
  JSON.parse(readFileSync(new URL(`../fixtures/replays-live/${name}.json`, import.meta.url), 'utf8')) as LiveGolden;

const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

/** The full app (default engine) for one user on today's post. */
const appAs = (w: World, userId: string): Hono =>
  createApp({
    ...w.p,
    context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: `name_${userId}` }),
  });

/** Sends each seat's samples in runs of up to 10 consecutive non-null samples, each before its deadline. */
const playThrough = async (w: World, apps: Hono[], matchId: string, start: number, frames: (InputSample | null)[][]) => {
  for (let window = 0; window < 600; window += 10) {
    w.p.clock.set(start + window * 100);
    for (const [slot, slotFrames] of frames.entries()) {
      let run: InputSample[] = [];
      const flush = async (): Promise<void> => {
        if (run.length === 0) return;
        const ack = await call<LiveInputAck>(apps[slot]!, 'POST', '/api/live/inputs', {
          matchId,
          from: run[0]!.sample,
          directions: run.map((s) => s.direction),
          builds: run.filter((s) => s.build).map((s) => s.sample),
        });
        assert.equal(ack.status, 200, JSON.stringify(ack.body));
        assert.deepEqual(ack.body.accepted, run.map((s) => s.sample));
        run = [];
      };
      for (let sample = window; sample < window + 10; sample += 1) {
        const frame = slotFrames[sample] ?? null;
        if (frame === null) await flush();
        else run.push(frame);
      }
      await flush();
    }
  }
};

/** Two players join, play a fixture's transcripts, and return the match. */
const playFixture = async (w: World, apps: Hono[], name: string) => {
  const fixture = golden(name);
  assert.equal(fixture.players, 2);
  const joined: LiveJoinResponse[] = [];
  for (const app of apps) joined.push((await call<LiveJoinResponse>(app, 'POST', '/api/live/join', {})).body);
  assert.deepEqual(joined.map((j) => j.slot), [0, 1]);
  const { matchId } = joined[0]!;
  const start = ms(joined[0]!.startAt);
  const frames = fixture.frames.map((runs) => decodeLiveRuns(runs));
  await playThrough(w, apps, matchId, start, frames);
  w.p.clock.set(ms(joined[0]!.resultAt));
  return { fixture, frames, matchId, start };
};

describe('live results with the shared bb-live-1 engine', () => {
  it('stores standings equal to a direct replay of the same inputs', async () => {
    const w = await world();
    const apps = [appAs(w, 't2_a'), appAs(w, 't2_b')];
    const { fixture, frames, matchId } = await playFixture(w, apps, 'm0-shared-bridge');

    const replies = await Promise.all(apps.map((app) => call<LiveResultResponse>(app, 'POST', '/api/live/result', { matchId })));
    assert.ok(replies.every((r) => r.status === 200), JSON.stringify(replies.map((r) => r.body)));

    const direct = replayLiveMatch(w.today.manifest, frames);
    assert.ok(direct.ok);
    const stored = JSON.parse((await w.p.redis.get(LiveKeys.result(matchId))) ?? 'null') as Omit<LiveResultResponse, 'me'>;
    assert.equal(stored.finalStateHash, direct.finalStateHash);
    const bySlot = (summaries: readonly LiveSlotSummary[]) =>
      [...summaries].sort((a, b) => a.slot - b.slot).map(({ slot, score, bestHaul, deposits, bridgesBuilt, bumps, logsLost, firstDepositTick }) => ({
        slot,
        score,
        bestHaul,
        deposits,
        bridgesBuilt,
        bumps,
        logsLost,
        firstDepositTick,
      }));
    assert.deepEqual(bySlot(stored.standings), bySlot(direct.summaries));
    assert.deepEqual(
      stored.standings.map((s) => s.score),
      direct.summaries.map((s) => s.score).sort((a, b) => b - a),
      'ordered by score'
    );
    // The map content equals the fixture's, so the engine reproduces the pinned scores.
    assert.deepEqual(bySlot(stored.standings).map((s) => s.score), fixture.expectedSummaries.map((s) => s.score));

    assert.deepEqual(replies.map((r) => r.body.me?.score), fixture.expectedSummaries.map((s) => s.score));
    for (const [i, id] of ['t2_a', 't2_b'].entries()) {
      assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), id), fixture.expectedSummaries[i]!.score);
    }
    assert.deepEqual(replies[0]!.body.standings.map((s) => s.displayName).sort(), ['name_t2_a', 'name_t2_b']);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });

  it('keeps each player’s best across real matches and settles unclaimed ones in the watchdog', async () => {
    const w = await world();
    const apps = [appAs(w, 't2_a'), appAs(w, 't2_b')];
    const first = await playFixture(w, apps, 'm0-shared-bridge');
    assert.equal((await call(apps[0]!, 'POST', '/api/live/result', { matchId: first.matchId })).status, 200);

    w.p.clock.set(first.start + 60_000 + LIVE_RULES.resultDelayMs);
    const second = await playFixture(w, apps, 'm0-west-contest');
    // Nobody asks for the second result: the default watchdog scores it with the real engine.
    w.p.clock.advance(60_000);
    const report = await runWatchdog(w.p);
    assert.equal(report.live.failed, 0);
    assert.ok(await w.p.redis.get(LiveKeys.result(second.matchId)));

    const best = (i: number) => Math.max(first.fixture.expectedSummaries[i]!.score, second.fixture.expectedSummaries[i]!.score);
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_a'), best(0));
    assert.equal(await w.p.redis.zScore(Keys.leaderboard(TODAY), 't2_b'), best(1));
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
  });
});
