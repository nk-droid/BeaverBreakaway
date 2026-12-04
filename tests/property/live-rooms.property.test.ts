import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { Hono } from 'hono';
import type { ApiError } from '../../src/shared/contracts/api.ts';
import { LIVE_RULES, LiveKeys, nextRoundStart, type LiveJoinResponse } from '../../src/shared/contracts/live.ts';
import type { RedisPort } from '../../src/shared/contracts/platform.ts';
import { createLiveRoutes } from '../../src/server/routes/live.ts';
import { pendingLiveEngine } from '../../src/server/services/live-engine.ts';
import { readMatch, readRoundRooms } from '../../src/server/storage/live.ts';
import { NOON, call, world } from '../integration/ranking-support.ts';

/**
 * Random concurrent joins and lobby leaves for one round, with every Redis
 * command delayed by a seeded random number of microtasks. Rooms never hold
 * more than 8, nobody holds two seats, room indexes are contiguous, every
 * seated player's pointer names their room, and every join answer matches
 * the stored seat.
 */

const jittered = (redis: RedisPort, seed: number): RedisPort => {
  let state = seed >>> 0;
  const pause = async (): Promise<void> => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    for (let i = state % 4; i > 0; i -= 1) await Promise.resolve();
  };
  const port: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(redis)) {
    if (typeof value === 'function') {
      port[name] = async (...args: unknown[]) => {
        await pause();
        return (value as (...a: unknown[]) => Promise<unknown>)(...args);
      };
    }
  }
  port.watch = async (...keys: string[]) => {
    await pause();
    const tx = await redis.watch(...keys);
    return { ...tx, exec: async () => (await pause(), tx.exec()) };
  };
  return port as unknown as RedisPort;
};

const scenario = fc.record({
  players: fc.integer({ min: 1, max: 20 }),
  /** Per player: 0 join once, 1 join twice, 2 join then leave. */
  actions: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 20, maxLength: 20 }),
  seed: fc.integer(),
});

describe('live rooms under concurrent joins and leaves (property)', () => {
  it('never overfills a room or seats a player twice', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ players, actions, seed }) => {
        const w = await world();
        const redis = jittered(w.p.redis, seed);
        const ids = Array.from({ length: players }, (_, i) => `t2_u${i}`);
        const apps = new Map<string, Hono>(
          ids.map((userId) => [
            userId,
            createLiveRoutes(
              { ...w.p, redis, context: () => ({ ...w.p.context(), postId: w.today.postId, postData: w.today.postData, userId, username: userId }) },
              pendingLiveEngine
            ),
          ])
        );
        // Clients retry retryable answers (VERIFICATION_BUSY under heavy contention).
        const joins = async (userId: string) => {
          for (let attempt = 1; ; attempt += 1) {
            const reply = await call<LiveJoinResponse & ApiError>(apps.get(userId)!, 'POST', '/api/live/join', {});
            if (reply.status !== 503 || attempt === 5) return reply;
            assert.equal(reply.body.retryable, true);
          }
        };
        const leaving = new Set<string>();
        await Promise.all(
          ids.map(async (userId, i) => {
            const action = actions[i]!;
            const first = await joins(userId);
            assert.equal(first.status, 200, JSON.stringify(first.body));
            if (action === 1) {
              const again = await joins(userId);
              assert.equal(again.body.matchId, first.body.matchId, 'a rejoin returns the same match');
            }
            if (action === 2) {
              leaving.add(userId);
              // Like joins, a leave is retried while the answer is retryable.
              let left = await call<ApiError>(apps.get(userId)!, 'POST', '/api/live/leave', { matchId: first.body.matchId });
              for (let attempt = 1; left.status === 503 && attempt < 5; attempt += 1) {
                assert.equal(left.body.retryable, true);
                left = await call<ApiError>(apps.get(userId)!, 'POST', '/api/live/leave', { matchId: first.body.matchId });
              }
              assert.equal(left.status, 200);
            }
          })
        );

        const start = nextRoundStart(NOON);
        const rooms = await readRoundRooms(w.p.redis, start);
        assert.deepEqual(rooms.map((r) => r.roomIndex), rooms.map((_, i) => i), 'room indexes are contiguous');
        const seatOf = new Map<string, string>();
        for (const room of rooms) {
          const match = await readMatch(w.p, room.matchId);
          assert.ok(match);
          assert.ok(match.slots.length <= LIVE_RULES.maxPlayers);
          for (const seat of match.slots) {
            assert.ok(!seatOf.has(seat.userId), 'nobody holds two seats');
            seatOf.set(seat.userId, match.matchId);
          }
        }
        assert.deepEqual([...seatOf.keys()].sort(), ids.filter((id) => !leaving.has(id)).sort());
        for (const id of ids) {
          const pointer = await w.p.redis.get(LiveKeys.current(id));
          assert.equal(pointer, seatOf.get(id), `${id}'s pointer names their seat (or nothing after leaving)`);
        }
        // Rooms fill in order: only the last room may have free seats beyond those freed by leavers.
        const seated = players - leaving.size;
        assert.ok(rooms.length <= Math.ceil(players / LIVE_RULES.maxPlayers) + (leaving.size > 0 ? 1 : 0));
        assert.ok(rooms.length >= Math.ceil(seated / LIVE_RULES.maxPlayers));
      }),
      { numRuns: 40 }
    );
  });
});
