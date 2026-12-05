/**
 * Logged-out guests in live races (D-046): a guest is known only by a hash
 * of the trusted loid, takes at most half of a room, races and is scored
 * like anyone, and never reaches the daily ranking, profile, streak,
 * leaderboard or moderator rankings. Its name is a stand-in (D-045).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hono } from 'hono';
import type { ApiError, LeaderboardResponse } from '../../src/shared/contracts/api.ts';
import { canonicalHash } from '../../src/shared/contracts/canonical.ts';
import {
  LIVE_RETENTION_MS,
  LIVE_RULES,
  LiveKeys,
  nextRoundStart,
  type LiveInputAck,
  type LiveJoinResponse,
  type LiveLeaveResponse,
  type LiveMatchRecord,
  type LiveMatchSnapshot,
  type LiveResultResponse,
} from '../../src/shared/contracts/live.ts';
import { Keys, RATE_LIMITS } from '../../src/shared/contracts/storage.ts';
import { parseIso } from '../../src/shared/contracts/time.ts';
import { randomName } from '../../src/shared/names.ts';
import { createApp } from '../../src/server/app.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import type { LiveScorer } from '../../src/server/services/live-engine.ts';
import { settleFinishedRounds } from '../../src/server/services/live.ts';
import { readModRankings } from '../../src/server/services/moderation.ts';
import { checkRankingInvariants, liveSourceId, recordLiveScore } from '../../src/server/services/ranking.ts';
import { GUEST_SEAT, guestSeatId, liveExpiresAt, readMatch } from '../../src/server/storage/live.ts';
import { NOON, TODAY, call, world, type World } from './ranking-support.ts';

/** Scores one log per build press (a deterministic stand-in for the live engine). */
const stubEngine: LiveScorer = {
  replayLiveMatch(manifest, frames) {
    const scores = frames.map((slot) => slot.filter((s) => s?.build === true).length);
    return {
      ok: true,
      summaries: scores.map((score, slot) => ({ slot, score, bestHaul: Math.min(score, 12), deposits: score > 0 ? 1 : 0, bridgesBuilt: 0, bumps: 0, logsLost: 0, firstDepositTick: score > 0 ? 1799 : null })),
      finalStateHash: canonicalHash(scores),
      state: { rulesVersion: 'bb-live-1', contentHash: manifest.contentHash, tick: 1800, finished: true, beavers: [], worldLogs: [], spent: [], bridges: {}, bridgeBuilders: {} },
    };
  },
};

type Who = { user: string } | { loid: string } | 'nobody';

/** A live router for one caller: a signed-in user, a logged-out guest with a loid, or nobody at all. */
const liveAs = (w: World, who: Who): Hono =>
  createLiveRoutes(
    {
      ...w.p,
      context: () => ({
        ...w.p.context(),
        postId: w.today.postId,
        postData: w.today.postData,
        userId: typeof who === 'object' && 'user' in who ? who.user : undefined,
        username: typeof who === 'object' && 'user' in who ? `name_${who.user}` : undefined,
        loid: typeof who === 'object' && 'loid' in who ? who.loid : undefined,
      }),
    },
    stubEngine
  );

const join = (app: Hono) => call<LiveJoinResponse & ApiError>(app, 'POST', '/api/live/join', {});
const leave = (app: Hono, matchId: string) => call<LiveLeaveResponse & ApiError>(app, 'POST', '/api/live/leave', { matchId });
const send = (app: Hono, matchId: string, from: number, directions: number[], builds: number[] = []) =>
  call<LiveInputAck & ApiError>(app, 'POST', '/api/live/inputs', { matchId, from, directions, builds });
const result = (app: Hono, matchId: string) => call<LiveResultResponse & ApiError>(app, 'POST', '/api/live/result', { matchId });
const snapshot = (app: Hono, matchId: string) => call<LiveMatchSnapshot & ApiError>(app, 'GET', `/api/live/match/${matchId}`);
const ms = (iso: string): number => parseIso(iso) ?? Number.NaN;

/** A loid shaped like Reddit's (never stored anywhere). */
const LOID = '000000001a2b3c4d5e.2.1765300000000.Z0FBQUFBQm5hbXBsZQ';
const loid = (n: number): string => `${LOID}-${n}`;

/** Everything the memory Redis holds, keys and values, as one string. */
const dump = async (w: World): Promise<string> => {
  const parts: string[] = [];
  for (const key of w.p.redis.controls.keys()) {
    parts.push(key);
    const value = await w.p.redis.get(key).catch(() => undefined);
    if (value !== undefined) parts.push(value);
    const hash = await w.p.redis.hGetAll(key).catch(() => ({}));
    parts.push(JSON.stringify(hash));
    const zset = await w.p.redis.zRange(key, 0, -1).catch(() => []);
    parts.push(JSON.stringify(zset));
  }
  return parts.join('\n');
};

/** Each caller presses build on its first `presses` samples (batches of ten at their deadlines). */
const play = async (w: World, players: [Hono, number][], matchId: string, start: number): Promise<void> => {
  for (let from = 0; from < 600; from += 10) {
    w.p.clock.set(start + from * 100);
    for (const [app, presses] of players) {
      const builds = Array.from({ length: 10 }, (_, i) => from + i).filter((sample) => sample < presses);
      const ack = await send(app, matchId, from, Array<number>(10).fill(64), builds);
      assert.equal(ack.status, 200, JSON.stringify(ack.body));
    }
  }
};

describe('guests in live races (D-046)', () => {
  it('refuses a caller with neither a user ID nor a loid, as before', async () => {
    const w = await world();
    assert.deepEqual([(await join(liveAs(w, 'nobody'))).status, (await join(liveAs(w, 'nobody'))).body.code], [401, 'AUTH_REQUIRED']);
    assert.equal((await join(liveAs(w, { loid: '' }))).body.code, 'AUTH_REQUIRED', 'an empty loid is no identity');
  });

  it('seats a guest by a hash of its loid, under a stable stand-in name, and never stores the loid', async () => {
    const w = await world();
    const guest = liveAs(w, { loid: LOID });
    const joined = await join(guest);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.guest, true);
    const seat = guestSeatId(LOID);
    assert.match(seat, GUEST_SEAT);
    const me = joined.body.players.find((p) => p.isMe)!;
    assert.equal(me.displayName, randomName(seat), 'the stand-in for its seat hash');
    assert.match(me.displayName, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
    const match = (await readMatch(w.p, joined.body.matchId))!;
    assert.equal(match.slots[joined.body.slot]?.userId, seat);
    assert.equal(await w.p.redis.get(LiveKeys.current(seat)), joined.body.matchId);

    // Rejoining (same loid) returns the same seat; another visitor gets another seat and name.
    const again = await join(liveAs(w, { loid: LOID }));
    assert.deepEqual([again.body.matchId, again.body.slot], [joined.body.matchId, joined.body.slot]);
    const other = await join(liveAs(w, { loid: loid(2) }));
    assert.notEqual(other.body.slot, joined.body.slot);
    assert.equal(other.body.players.filter((p) => p.isMe).length, 1);

    // Signed-in players are seated by user ID with their Reddit name, as before.
    const user = await join(liveAs(w, { user: 't2_ann' }));
    assert.equal(user.body.guest, false);
    assert.equal(user.body.players.find((p) => p.isMe)?.displayName, 'name_t2_ann');

    const everything = await dump(w);
    assert.ok(!everything.includes(LOID), 'the raw loid is stored nowhere');
    assert.ok(!everything.includes('Z0FBQUFBQm5hbXBsZQ'), 'not even part of it');
    // No per-player seat index for a guest (it exists for data deletion, which guests don't have).
    assert.equal(await w.p.redis.zCard(LiveKeys.userMatches(seat)), 0);
    assert.equal(await w.p.redis.zCard(LiveKeys.userMatches('t2_ann')), 1);
    // The pointer expires with the match, like everything else of a guest's.
    assert.equal(w.p.redis.controls.ttlOf(LiveKeys.current(seat)), liveExpiresAt(ms(joined.body.startAt)));
    assert.equal(w.p.redis.controls.ttlOf(LiveKeys.match(joined.body.matchId)), ms(joined.body.finishAt) + LIVE_RETENTION_MS);
  });

  it('lets guests take at most 4 of a room’s 8 seats: more guests open the next room, players fill the rest', async () => {
    const w = await world();
    assert.equal(LIVE_RULES.maxGuests, 4);
    const guests = await Promise.all(Array.from({ length: 10 }, (_, i) => join(liveAs(w, { loid: loid(i) }))));
    assert.ok(guests.every((g) => g.status === 200 && g.body.guest), JSON.stringify(guests.find((g) => g.status !== 200)?.body));
    const users = await Promise.all(Array.from({ length: 6 }, (_, i) => join(liveAs(w, { user: `t2_u${i}` }))));
    assert.ok(users.every((u) => u.status === 200 && !u.body.guest));
    const start = nextRoundStart(NOON);
    const rooms = new Map<string, LiveMatchRecord>();
    for (const r of [...guests, ...users]) rooms.set(r.body.matchId, (await readMatch(w.p, r.body.matchId))!);
    assert.ok([...rooms.keys()].every((id) => id.startsWith(`${start}-`)), 'everyone is in the same round');
    const counts = [...rooms.values()].sort((a, b) => a.roomIndex - b.roomIndex).map((m) => [m.slots.filter((s) => s.userId.startsWith('guest:')).length, m.slots.length]);
    assert.deepEqual(counts, [[4, 8], [4, 6], [2, 2]], 'guests 4 + 4 + 2; the six players fill room 0, then room 1');
    for (const room of rooms.values()) {
      const names = room.slots.map((s) => s.displayName);
      assert.equal(new Set(names).size, names.length, `room ${room.roomIndex}: no two seats share a name`);
    }
  });

  it('gives two guests whose stand-ins collide different names in the same room', async () => {
    const w = await world();
    // Find two loids whose seat hashes give the same stand-in (1,024 names: a pair turns up quickly).
    const seen = new Map<string, string>();
    let pair: [string, string] | null = null;
    for (let i = 0; i < 5_000 && !pair; i += 1) {
      const name = randomName(guestSeatId(loid(i)));
      const earlier = seen.get(name);
      if (earlier !== undefined) pair = [earlier, loid(i)];
      else seen.set(name, loid(i));
    }
    assert.ok(pair, 'a colliding pair');
    const a = await join(liveAs(w, { loid: pair[0] }));
    const b = await join(liveAs(w, { loid: pair[1] }));
    assert.equal(a.body.matchId, b.body.matchId);
    const names = b.body.players.map((p) => p.displayName);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
    assert.ok(names.every((n) => /^[A-Z][a-z]+ [A-Z][a-z]+$/.test(n)));
  });

  it('applies the same input validation and rate limits to guests, and lets a guest leave the lobby', async () => {
    const w = await world();
    const guest = liveAs(w, { loid: LOID });
    const joined = (await join(guest)).body;
    const start = ms(joined.startAt);
    w.p.clock.set(start + 500);
    assert.equal((await send(guest, joined.matchId, 0, [300])).body.code, 'INPUT_INVALID', 'a direction past 256');
    assert.equal((await call<ApiError>(guest, 'POST', '/api/live/inputs', { matchId: joined.matchId, from: 0, directions: [64], builds: [], userId: 't2_ann' })).body.code, 'INPUT_INVALID', 'no extra fields');
    const stranger = liveAs(w, { loid: loid(9) });
    assert.equal((await send(stranger, joined.matchId, 0, [64])).body.code, 'RUN_OWNER_MISMATCH', 'a guest without a seat here');
    // The input budget is the same as a player's, counted per guest seat.
    w.p.clock.set(start + 1_000);
    const acks = [];
    for (let i = 0; i < RATE_LIMITS.inputs.max + 1; i += 1) acks.push(await send(guest, joined.matchId, 5 + i, [64]));
    assert.deepEqual(acks.slice(0, -1).map((a) => a.status), Array<number>(RATE_LIMITS.inputs.max).fill(200));
    assert.equal(acks.at(-1)?.body.code, 'RATE_LIMITED');
    assert.equal(await w.p.redis.get(Keys.rate('inputs', guestSeatId(LOID), start + 1_000)), String(RATE_LIMITS.inputs.max + 1));

    // Leaving works before the round, as for anyone.
    const w2 = await world();
    const g2 = liveAs(w2, { loid: LOID });
    const seat = (await join(g2)).body;
    assert.deepEqual((await leave(g2, seat.matchId)).body, { matchId: seat.matchId, left: true });
    assert.equal(await w2.p.redis.get(LiveKeys.current(guestSeatId(LOID))), undefined);
    assert.equal((await readMatch(w2.p, seat.matchId))?.slots.length, 0);
  });

  it('scores a guest from its stored inputs, shows it in the standings and keeps it out of every ranking', async () => {
    const w = await world();
    const guest = liveAs(w, { loid: LOID });
    const ann = liveAs(w, { user: 't2_ann' });
    const bob = liveAs(w, { user: 't2_bob' });
    const g = (await join(guest)).body;
    await join(ann);
    await join(bob);
    const start = ms(g.startAt);
    await play(w, [[guest, 9], [ann, 5], [bob, 2]], g.matchId, start);

    const view = await snapshot(guest, g.matchId);
    assert.equal(view.body.players.find((p) => p.isMe)?.slot, g.slot, 'the snapshot knows which seat is the guest’s');

    w.p.clock.set(ms(g.resultAt));
    const mine = await result(guest, g.matchId);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const standings = mine.body.standings;
    assert.deepEqual(standings.map((s) => [s.displayName, s.score, s.place]), [
      [randomName(guestSeatId(LOID)), 9, 1],
      ['name_t2_ann', 5, 2],
      ['name_t2_bob', 2, 3],
    ], 'the guest wins this race, by its replayed score');
    assert.deepEqual(mine.body.me, { slot: g.slot, score: 9, personalBest: 9, improved: false, dailyRank: null, participants: 2, guest: true }, 'never a daily rank');

    // The players are ranked; the guest is not, anywhere.
    const annResult = await result(ann, g.matchId);
    assert.deepEqual([annResult.body.me?.dailyRank, annResult.body.me?.participants, annResult.body.me?.guest], [1, 2, false], 'ann ranks first of two: the guest’s 9 does not count');
    const seat = guestSeatId(LOID);
    assert.deepEqual((await w.p.redis.zRange(Keys.leaderboard(TODAY), 0, -1, { reverse: true })).map((r) => [r.member, r.score]), [['t2_ann', 5], ['t2_bob', 2]]);
    assert.deepEqual(await w.p.redis.hGetAll(Keys.buckets(TODAY)), { '5': '1', '2': '1' });
    for (const key of [Keys.best(TODAY, seat), Keys.profile(seat), Keys.userDays(seat)]) assert.equal(w.p.redis.controls.keys(key).length, 0, `${key} is never written`);
    assert.ok((await checkRankingInvariants(w.p, TODAY)).ok);
    // The watchdog's sweep and a direct record call refuse the guest too.
    await settleFinishedRounds(w.p, stubEngine, ms(g.resultAt) + 1_000);
    const direct = await recordLiveScore(w.p, { day: TODAY, userId: seat, sourceId: liveSourceId(g.matchId, g.slot), score: 9, bestHaul: 9, bridgesBuilt: 0, challengeId: w.today.manifest.challengeId });
    assert.deepEqual(direct, { status: 'aborted', value: { kind: 'skipped', reason: 'guest' }, attempts: 0 });
    assert.equal(await w.p.redis.zCard(Keys.leaderboard(TODAY)), 2);

    // The public leaderboard and the moderators' rankings list only the two players.
    w.p.reddit.names.set('t2_ann', 'ann');
    w.p.reddit.names.set('t2_bob', 'bob');
    w.p.as({ postId: w.today.postId, postData: w.today.postData, userId: undefined, username: undefined, loid: LOID });
    const board = await call<LeaderboardResponse>(createApp(w.p), 'GET', '/api/leaderboard');
    assert.deepEqual(board.body.rows.map((r) => [r.displayName, r.score]), [['ann', 5], ['bob', 2]]);
    assert.equal(board.body.me, null, 'a guest has no row of its own');
    const mod = await readModRankings(w.p, TODAY, 1);
    assert.deepEqual(mod.rows.map((r) => r.userId), ['t2_ann', 't2_bob']);
    assert.ok(!(await dump(w)).includes(LOID), 'the loid is still stored nowhere');
  });
});
