/**
 * The preview's computer players (harness only, scripts/preview-bots.ts) as
 * real participants: on the real app and fake platform, with the clock
 * stepped by hand, they join the next round through /api/live/join, send
 * their inputs in 200 ms batches, show up on the realtime channel like
 * anyone, and get server-verified scores from /api/live/result. Two crews
 * take turns so every round has bots, and a full room holds seven bots and
 * one person.
 */
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, it } from 'node:test';
import { LIVE_RULES, liveChannel, nextRoundStart, type LiveJoinResponse, type LiveRealtimeMessage } from '../../src/shared/contracts/live.ts';
import type { Deps, RequestContext } from '../../src/shared/contracts/platform.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { createApp } from '../../src/server/app.ts';
import { BOT_CREWS, botUser, createBots, crewOf, type BotSkillSetting } from '../../scripts/preview-bots.ts';
import { NOON, world } from './ranking-support.ts';

const setup = async (count: number, skill: BotSkillSetting) => {
  const w = await world(NOON);
  const contexts = new AsyncLocalStorage<RequestContext>();
  const listeners = new Map<string, Set<(message: unknown) => void>>();
  const heard: { channel: string; message: LiveRealtimeMessage }[] = [];
  const deps: Deps = {
    ...w.p,
    realtime: {
      send: async (channel, message) => {
        heard.push({ channel, message: message as LiveRealtimeMessage });
        for (const listener of listeners.get(channel) ?? []) listener(message);
      },
    },
    context: () => contexts.getStore() ?? w.p.context(),
  };
  const app = createApp(deps);
  const as = (userId: string, username: string): RequestContext => ({ userId, username, postId: w.today.postId, subredditName: 'test', postData: w.today.postData });
  const bots = createBots(
    {
      request: async (cookie, method, path, body) => {
        const bot = botUser(cookie);
        assert.ok(bot, `a bot cookie: ${cookie}`);
        const init: RequestInit = { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) };
        const res = await contexts.run(as(bot.id, bot.name), () => app.request(path, init));
        return { status: res.status, body: (await res.json()) as unknown };
      },
      subscribe: (channel, listener) => {
        let set = listeners.get(channel);
        if (!set) listeners.set(channel, (set = new Set()));
        set.add(listener);
        return () => set.delete(listener);
      },
      now: () => w.p.clock.now(),
      manifest: () => w.today.manifest,
      log: () => undefined,
    },
    { count, skill, autoStart: false }
  );
  /** Steps the clock to `until` in loop-sized steps, pumping the bots at each. */
  const runTo = async (until: number): Promise<void> => {
    while (w.p.clock.now() < until) {
      w.p.clock.set(Math.min(until, w.p.clock.now() + 50));
      await bots.pump();
    }
  };
  const person = (name: string) => (method: 'GET' | 'POST', path: string, body?: unknown) =>
    contexts.run(as(`t2_${name}`, name), () => app.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) }));
  return { w, bots, heard, runTo, person };
};

describe('preview computer players', () => {
  it('join the next round, race through the real routes and get server-verified scores', async () => {
    const { w, bots, heard, runTo } = await setup(3, 'mixed');
    await bots.pump();
    const start = nextRoundStart(w.p.clock.now());
    const status = bots.status();
    assert.equal(parseIso(status.nextRoundAt), start);
    assert.deepEqual(
      status.bots.map((b) => [b.skill, b.seated]),
      [['easy', true], ['normal', true], ['hard', true]]
    );
    const crew = BOT_CREWS[crewOf(start)]!.slice(0, 3).map((tree) => `${tree} bot`);
    assert.deepEqual(status.bots.map((b) => b.name), crew);

    await runTo(start + 61_000 + LIVE_RULES.resultDelayMs + 500);
    const race = bots.status().lastRace;
    assert.ok(race, 'a result came back');
    assert.deepEqual(race.standings.map((s) => s.name).sort(), [...crew].sort());
    assert.ok(race.standings.every((s) => s.bot));
    const score = (name: string): number => race.standings.find((s) => s.name === name)!.score;
    assert.ok(score(crew[1]!) > 0, 'the normal bot banks logs');
    assert.ok(score(crew[2]!) > 0, 'the hard bot banks logs');

    // Everyone else saw them like any player: a roster per join, then their inputs.
    const channel = liveChannel(`${start}-0`);
    const messages = heard.filter((h) => h.channel === channel).map((h) => h.message);
    const roster = messages.filter((m) => m.t === 'roster').at(-1);
    assert.deepEqual(roster?.t === 'roster' ? roster.players.map((p) => p.displayName).sort() : [], [...crew].sort());
    for (let slot = 0; slot < 3; slot += 1) {
      const samples = messages.flatMap((m) => (m.t === 'inputs' && m.slot === slot ? m.d : []));
      assert.ok(samples.length > 550, `slot ${slot} sent its samples (${samples.length})`);
    }
    assert.ok(messages.some((m) => m.t === 'result'));
  });

  it('the other crew takes the next round, a full room is seven bots and a person, and count 0 leaves', async () => {
    const { w, bots, runTo, person } = await setup(7, 'normal');
    await bots.pump();
    const first = nextRoundStart(w.p.clock.now());
    const firstCrew = bots.status().bots.map((b) => b.name);
    assert.equal(firstCrew.length, 7);
    const ann = person('ann');
    const joined = (await (await ann('POST', '/api/live/join', {})).json()) as LiveJoinResponse;
    assert.equal(joined.players.length, 8, 'seven bots and ann fill the room');
    assert.equal(parseIso(joined.startAt), first);

    // Once the first round's joining has closed, the other crew holds the next one.
    await runTo(first - LIVE_RULES.joinCloseMs + 200);
    const second = bots.status();
    assert.equal(parseIso(second.nextRoundAt), first + LIVE_RULES.roundCadenceMs);
    assert.deepEqual(second.racing.length, 0, 'not started yet');
    assert.ok(second.bots.every((b) => b.seated));
    assert.equal(second.bots.filter((b) => firstCrew.includes(b.name)).length, 0, 'a different crew');

    await bots.configure({ count: 0 });
    assert.deepEqual(bots.status().bots, []);
    await runTo(first + 1_000);
    assert.equal(bots.status().racing.length, 7, 'the first crew still races its round');
  });
});
