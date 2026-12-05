import type { InputSample } from '../../shared/contracts/engine.ts';
import {
  LIVE_RULES,
  LiveKeys,
  RULES_LIVE,
  liveChannel,
  nextRoundStart,
  sampleDeadline,
  sampleFinalAt,
  type LiveInputAck,
  type LiveInputBatch,
  type LiveJoinResponse,
  type LiveLeaveResponse,
  type LiveMatchPhase,
  type LiveMatchRecord,
  type LiveMatchSnapshot,
  type LiveMatchTiming,
  type LivePlayer,
  type LiveRealtimeMessage,
  type LiveResultResponse,
  type LiveSlotSummary,
  type LiveStanding,
} from '../../shared/contracts/live.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { competitionState, dayKeyOf, dayWindow, isoOf } from '../../shared/contracts/time.ts';
import { distinctName, seatName } from '../../shared/names.ts';
import { fail, liveSeatOf, requireLivePlayer } from '../routes/http.ts';
import {
  abort,
  commit,
  consumeRateLimit,
  liveExpiresAt,
  liveFinishAt,
  liveMatchId,
  LIVE_MATCH_ID,
  loadChallenge,
  putLiveResultOnce,
  putMatch,
  readBest,
  readLiveResult,
  readMatch,
  readRoundRooms,
  readSlotInputs,
  storeFirstSamples,
  encodeSample,
  isGuestSeat,
  isLiveTombstone,
  LIVE_TOMBSTONE_NAME,
  liveTombstoneId,
  withTransaction,
  type StoredLiveResult,
  type TxWriter,
} from '../storage/index.ts';
import type { LiveScorer } from './live-engine.ts';
import { standInSeed } from './names.ts';
import { liveSourceId, recordLiveScore } from './ranking.ts';
import { BUSY_RETRY_MS, UNAVAILABLE_MESSAGES, resolvePostChallenge } from './session.ts';
import { readStanding } from './standing.ts';

/**
 * Live matches (contract C7, D-037). Rounds of up to 8 start on the UTC
 * minute; players exchange only input samples; after the round the server
 * replays every slot's stored inputs with the shared live engine and records
 * each player's score through the daily ranking machinery. Identity, day and
 * match membership come only from trusted context and stored records.
 * Logged-out guests (D-046) hold seats keyed by a hash of their loid: they
 * race and are scored like anyone, but their scores are never recorded.
 */

const SAMPLES = 600;
const MAX_BATCH = 10;

// ------------------------------------------------------------ timing and views

export const liveResultAt = (roundStartMs: number): number => liveFinishAt(roundStartMs) + LIVE_RULES.resultDelayMs;
export const liveJoinClosesAt = (roundStartMs: number): number => roundStartMs - LIVE_RULES.joinCloseMs;

export const liveTiming = (match: Pick<LiveMatchRecord, 'matchId' | 'dayKey' | 'roundStartMs'>, now: number): LiveMatchTiming => ({
  matchId: match.matchId,
  dayKey: match.dayKey,
  joinClosesAt: isoOf(liveJoinClosesAt(match.roundStartMs)),
  startAt: isoOf(match.roundStartMs),
  finishAt: isoOf(liveFinishAt(match.roundStartMs)),
  resultAt: isoOf(liveResultAt(match.roundStartMs)),
  serverNow: isoOf(now),
});

export const livePhase = (roundStartMs: number, now: number): LiveMatchPhase =>
  now < roundStartMs ? 'LOBBY' : now < liveFinishAt(roundStartMs) ? 'RUNNING' : 'FINISHED';

/**
 * Highest sample that is final everywhere: its sampleFinalAt has passed
 * (D-042), so no accepted write can still be landing. -1 before the first.
 */
export const confirmedThrough = (roundStartMs: number, now: number): number => {
  const past = now - sampleFinalAt(roundStartMs, 0);
  return past <= 0 ? -1 : Math.min(SAMPLES - 1, Math.ceil(past / 100) - 1);
};

const playersOf = (match: LiveMatchRecord, userId: string | undefined): LivePlayer[] =>
  match.slots.map((slot, index) => ({ slot: index, displayName: slot.displayName, isMe: slot.userId === userId }));

const broadcast = async (deps: Deps, matchId: string, message: LiveRealtimeMessage): Promise<void> => {
  try {
    await deps.realtime.send(liveChannel(matchId), message);
  } catch {
    // Realtime is best effort; clients recover from GET /api/live/match/:id.
    deps.log.event({ action: 'live.broadcast', status: 'warn', error: message.t });
  }
};

const broadcastRoster = (deps: Deps, match: LiveMatchRecord): Promise<void> =>
  broadcast(deps, match.matchId, {
    t: 'roster',
    players: match.slots.map((slot, index) => ({ slot: index, displayName: slot.displayName })),
  });

const joinResponse = (match: LiveMatchRecord, userId: string, now: number): LiveJoinResponse => ({
  ...liveTiming(match, now),
  slot: match.slots.findIndex((slot) => slot.userId === userId),
  channel: liveChannel(match.matchId),
  contentHash: match.contentHash,
  rulesVersion: RULES_LIVE,
  players: playersOf(match, userId),
  guest: isGuestSeat(userId),
});

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseMatchRequest = (body: unknown): { matchId: string } => {
  if (!isObj(body) || Object.keys(body).join(',') !== 'matchId' || typeof body.matchId !== 'string' || !LIVE_MATCH_ID.test(body.matchId)) {
    return fail('INPUT_INVALID', 'Expected exactly { "matchId": "<match ID>" }');
  }
  return { matchId: body.matchId };
};

// ------------------------------------------------------------ join

/** The caller's current or next match: one they hold a slot in that has not finished. */
const currentMatch = async (deps: Deps, userId: string, now: number): Promise<LiveMatchRecord | null> => {
  const matchId = await deps.redis.get(LiveKeys.current(userId));
  if (matchId === undefined) return null;
  const match = await readMatch(deps, matchId);
  return match && now < liveFinishAt(match.roundStartMs) && match.slots.some((slot) => slot.userId === userId) ? match : null;
};

/**
 * Records the seat in the player's match index (for data deletion). The
 * index expires with the newest match; members past retention are pruned on
 * the next join.
 */
const indexSeat = async (tx: TxWriter, userId: string, matchId: string, start: number): Promise<void> => {
  await tx.zAdd(LiveKeys.userMatches(userId), { member: matchId, score: start });
  await tx.expireAt(LiveKeys.userMatches(userId), liveExpiresAt(start));
};

const pruneSeatIndex = async (deps: Deps, userId: string, now: number): Promise<void> => {
  const expired = await deps.redis.zRangeByScore(LiveKeys.userMatches(userId), 0, now - liveExpiresAt(0), 200);
  if (expired.length > 0) await deps.redis.zRem(LiveKeys.userMatches(userId), expired.map((row) => row.member));
};

type JoinDecision = { kind: 'joined' | 'existing'; match: LiveMatchRecord } | { kind: 'retry' };

/**
 * POST /api/live/join. Returns the caller's current or next match if they
 * have one. Otherwise joins the first room of the next round with a free
 * slot, opening room index+1 when every room is full, in one optimistic
 * transaction over the round's room set, the target room and the caller's
 * pointer: concurrent joiners never overfill a room, create a room twice or
 * get two seats. Contention past the retry budget answers a retryable
 * VERIFICATION_BUSY.
 * The post must be today's canonical open daily and the round must start
 * before the day's close. Joining closes LIVE_RULES.joinCloseMs before a
 * round (inclusive): later joins go to the round after.
 *
 * A seat is named with the Reddit username, else the name lookup, else a
 * stand-in (D-045). A guest (D-046) always gets the stand-in for its seat
 * hash, takes only a room with fewer than LIVE_RULES.maxGuests guests (else
 * opens the next room, like any overflow) and is not put in the seat index.
 */
export const joinLive = async (deps: Deps): Promise<LiveJoinResponse> => {
  const player = requireLivePlayer(deps);
  const userId = player.seatId;
  const now = deps.clock.now();
  const limit = await consumeRateLimit(deps, 'join', userId, now);
  if (!limit.allowed) return fail('RATE_LIMITED', 'Too many joins. Try again shortly.', limit.retryAfterMs);

  const existing = await currentMatch(deps, userId, now);
  if (existing) return joinResponse(existing, userId, now);

  const resolved = await resolvePostChallenge(deps);
  if (resolved.unavailable?.reason === 'VOIDED') return fail('DAILY_CLOSED', resolved.unavailable.message);
  if (resolved.unavailable || !resolved.challenge || !resolved.post?.canonical) {
    return fail('CHALLENGE_UNAVAILABLE', resolved.unavailable?.message ?? UNAVAILABLE_MESSAGES.NO_CHALLENGE);
  }
  const { manifest } = resolved.challenge;
  const day = dayWindow(manifest.dayKey);
  if (manifest.dayKey !== dayKeyOf(now) || competitionState(now, day, false) !== 'OPEN') {
    return fail('DAILY_CLOSED', "Live play is only open on today's daily post.");
  }
  const start = nextRoundStart(now);
  if (start >= day.closesAt) return fail('DAILY_CLOSED', "Today's last live round has already started. A new daily opens at 00:00 UTC.");
  const known = player.guest ? null : (player.username ?? (await deps.reddit.displayName(player.userId).catch(() => null)));
  const nameSeed = player.guest ? player.seatId : standInSeed(manifest.dayKey, player.userId);
  /** The seat's name in a room: the account's own, else a stand-in no one else in the room has. */
  const nameIn = (room: LiveMatchRecord | null): string =>
    known && known.trim().length > 0 ? known : distinctName(nameSeed, room?.slots.map((seat) => seat.displayName) ?? []);
  /** A room this player may take a seat in. */
  const fits = (room: LiveMatchRecord): boolean =>
    room.slots.length < LIVE_RULES.maxPlayers &&
    (!player.guest || room.slots.filter((seat) => isGuestSeat(seat.userId)).length < LIVE_RULES.maxGuests);
  if (!player.guest) await pruneSeatIndex(deps, userId, now);

  for (let round = 0; round < 8; round += 1) {
    // Choose a target outside the transaction, then watch only what the seat
    // depends on: the round's room set (a new room changes it), the target
    // room (its seats) and the caller's pointer (one seat per player).
    const rooms = await readRoundRooms(deps.redis, start);
    const matches = await Promise.all(rooms.map((room) => readMatch(deps, room.matchId)));
    const openIndex = matches.findIndex((match) => match !== null && fits(match));
    const roomIndex =
      openIndex >= 0 ? rooms[openIndex]!.roomIndex : rooms.length === 0 ? 0 : Math.max(...rooms.map((room) => room.roomIndex)) + 1;
    const matchId = liveMatchId(start, roomIndex);
    const roomSet = rooms.map((room) => room.matchId).join();
    const result = await withTransaction<JoinDecision>(
      deps.redis,
      [LiveKeys.round(start), LiveKeys.current(userId), LiveKeys.match(matchId)],
      async () => {
        const mine = await currentMatch(deps, userId, now);
        if (mine) return abort({ kind: 'existing', match: mine });
        if ((await readRoundRooms(deps.redis, start)).map((room) => room.matchId).join() !== roomSet) return abort({ kind: 'retry' });
        const target = await readMatch(deps, matchId);
        const seat = { userId, displayName: nameIn(target), joinedAt: now };
        if (openIndex >= 0) {
          if (!target || !fits(target)) return abort({ kind: 'retry' });
          const joined: LiveMatchRecord = { ...target, slots: [...target.slots, seat] };
          return commit<JoinDecision>({ kind: 'joined', match: joined }, async (tx) => {
            await putMatch(tx, joined);
            await tx.set(LiveKeys.current(userId), joined.matchId, { expireAtMs: liveExpiresAt(start) });
            if (!player.guest) await indexSeat(tx, userId, joined.matchId, start);
          });
        }
        if (target) return abort({ kind: 'retry' });
        const created: LiveMatchRecord = {
          matchId,
          dayKey: manifest.dayKey,
          challengeId: manifest.challengeId,
          contentHash: manifest.contentHash,
          rulesVersion: RULES_LIVE,
          roundStartMs: start,
          roomIndex,
          slots: [seat],
        };
        return commit<JoinDecision>({ kind: 'joined', match: created }, async (tx) => {
          await putMatch(tx, created);
          await tx.zAdd(LiveKeys.round(start), { member: matchId, score: roomIndex });
          await tx.expireAt(LiveKeys.round(start), liveExpiresAt(start));
          await tx.set(LiveKeys.current(userId), matchId, { expireAtMs: liveExpiresAt(start) });
          if (!player.guest) await indexSeat(tx, userId, matchId, start);
        });
      },
      { maxRetries: 3 }
    );
    if (result.status === 'conflict' || result.value.kind === 'retry') continue;
    const { match } = result.value;
    if (result.value.kind === 'joined') {
      deps.log.event({ action: 'live.join', status: 'ok', dayKey: match.dayKey });
      await broadcastRoster(deps, match);
    }
    return joinResponse(match, userId, now);
  }
  return fail('VERIFICATION_BUSY', 'Many players are joining at once. Try again.', BUSY_RETRY_MS);
};

// ------------------------------------------------------------ leave

/**
 * POST /api/live/leave { matchId }. Lobby only: until joining closes. Frees
 * the slot and compacts later slots down (safe before the start, when no
 * input exists yet), then broadcasts the roster. Idempotent.
 */
export const leaveLive = async (deps: Deps, body: unknown): Promise<LiveLeaveResponse> => {
  const player = requireLivePlayer(deps);
  const userId = player.seatId;
  const { matchId } = parseMatchRequest(body);
  const now = deps.clock.now();
  type Leave = { kind: 'left'; match: LiveMatchRecord } | { kind: 'noop' } | { kind: 'missing' } | { kind: 'started' };
  const result = await withTransaction<Leave>(deps.redis, [LiveKeys.match(matchId), LiveKeys.current(userId)], async () => {
    const match = await readMatch(deps, matchId);
    if (!match) return abort({ kind: 'missing' });
    if (now > liveJoinClosesAt(match.roundStartMs)) return abort({ kind: 'started' });
    const index = match.slots.findIndex((slot) => slot.userId === userId);
    if (index < 0) return abort({ kind: 'noop' });
    const left: LiveMatchRecord = { ...match, slots: match.slots.filter((_, i) => i !== index) };
    const pointer = await deps.redis.get(LiveKeys.current(userId));
    return commit<Leave>({ kind: 'left', match: left }, async (tx) => {
      await putMatch(tx, left);
      if (pointer === matchId) await tx.del(LiveKeys.current(userId));
      if (!player.guest) await tx.zRem(LiveKeys.userMatches(userId), [matchId]);
    });
    // Joiners to the same room rewrite its record, so a leave gets the join's retry budget.
  }, { maxRetries: 6 });
  if (result.status === 'conflict') return fail('VERIFICATION_BUSY', 'The lobby is busy. Try again.', BUSY_RETRY_MS);
  const decision = result.value;
  if (decision.kind === 'missing') return fail('NOT_FOUND', 'That match does not exist.');
  if (decision.kind === 'started') return fail('CONFLICT', 'The round is about to start, so you can no longer leave it.');
  if (decision.kind === 'left') await broadcastRoster(deps, decision.match);
  return { matchId, left: true };
};

// ------------------------------------------------------------ inputs

/** Validates a LiveInputBatch exactly: 1-10 samples in 0..599, directions 0..256, builds within the batch. */
export const parseLiveInputBatch = (body: unknown): LiveInputBatch => {
  const bad = (message: string): never => fail('INPUT_INVALID', message);
  if (!isObj(body) || Object.keys(body).sort().join(',') !== 'builds,directions,from,matchId') {
    return bad('Expected exactly { matchId, from, directions, builds }');
  }
  const { matchId, from, directions, builds } = body;
  if (typeof matchId !== 'string' || !LIVE_MATCH_ID.test(matchId)) return bad('Invalid match ID');
  if (!Number.isSafeInteger(from) || (from as number) < 0 || (from as number) >= SAMPLES) return bad('from must be a sample 0-599');
  if (!Array.isArray(directions) || directions.length < 1 || directions.length > MAX_BATCH) {
    return bad(`directions must hold 1-${MAX_BATCH} samples`);
  }
  const first = from as number;
  const last = first + directions.length - 1;
  if (last >= SAMPLES) return bad('The batch runs past sample 599');
  if (!directions.every((d) => Number.isSafeInteger(d) && (d as number) >= 0 && (d as number) <= 256)) {
    return bad('Directions must be integers 0-256');
  }
  if (
    !Array.isArray(builds) ||
    builds.length > directions.length ||
    !builds.every((b) => Number.isSafeInteger(b) && (b as number) >= first && (b as number) <= last) ||
    new Set(builds).size !== builds.length
  ) {
    return bad('builds must list distinct samples within the batch');
  }
  return { matchId, from: first, directions: directions as number[], builds: builds as number[] };
};

/** Consecutive runs of samples, as realtime messages carry them. */
const runsOf = (samples: readonly number[]): number[][] => {
  const runs: number[][] = [];
  for (const sample of [...samples].sort((a, b) => a - b)) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === sample - 1) run.push(sample);
    else runs.push([sample]);
  }
  return runs;
};

/**
 * POST /api/live/inputs. The caller must hold a slot in the match. Sample k
 * is accepted while serverNow <= sampleDeadline(start, k), and only if the
 * slot has no value for it yet (first write wins); a resend of the stored
 * value is acknowledged as accepted. The clock is checked again just before
 * the write: a sample whose commit would start after deadline +
 * commitMarginMs/2 is dropped and reported late (D-042). Inputs open once joining has closed (the
 * roster is final). Newly stored samples are relayed on the match channel as
 * consecutive runs. A few Redis commands per call.
 */
export const submitLiveInputs = async (deps: Deps, body: unknown): Promise<LiveInputAck> => {
  const userId = requireLivePlayer(deps).seatId;
  const batch = parseLiveInputBatch(body);
  const now = deps.clock.now();
  const limit = await consumeRateLimit(deps, 'inputs', userId, now);
  if (!limit.allowed) return fail('RATE_LIMITED', 'Inputs are arriving too fast.', limit.retryAfterMs);
  const match = await readMatch(deps, batch.matchId);
  if (!match) return fail('NOT_FOUND', 'That match does not exist.');
  const slot = match.slots.findIndex((seat) => seat.userId === userId);
  if (slot < 0) return fail('RUN_OWNER_MISMATCH', 'You do not have a slot in this match.');
  const opensAt = liveJoinClosesAt(match.roundStartMs);
  if (now <= opensAt) return fail('RUN_TOO_EARLY', 'The round has not started yet.', opensAt + 1 - now);

  const builds = new Set(batch.builds);
  const values = new Map<number, string>();
  const late: number[] = [];
  batch.directions.forEach((direction, i) => {
    const sample = batch.from + i;
    if (now <= sampleDeadline(match.roundStartMs, sample)) values.set(sample, encodeSample(direction, builds.has(sample)));
    else late.push(sample);
  });
  // Re-checked just before the writes (D-042): a commit starting more than half
  // the margin after the deadline is dropped as late, so it can never land
  // after another reader has already treated the sample as final.
  const { stored, existing, late: dropped } = await storeFirstSamples(deps.redis, match.matchId, slot, values, {
    now: () => deps.clock.now(),
    latestCommitAt: (sample) => sampleDeadline(match.roundStartMs, sample) + LIVE_RULES.commitMarginMs / 2,
  });
  late.push(...dropped);
  const accepted = [...values.keys()].filter((sample) => stored.includes(sample) || existing.get(sample) === values.get(sample));
  if (stored.length > 0) {
    await deps.redis.expireAt(LiveKeys.inputs(match.matchId, slot), liveExpiresAt(match.roundStartMs));
    for (const run of runsOf(stored)) {
      await broadcast(deps, match.matchId, {
        t: 'inputs',
        slot,
        from: run[0]!,
        d: run.map((sample) => batch.directions[sample - batch.from]!),
        b: run.filter((sample) => builds.has(sample)),
      });
    }
  }
  return { accepted: accepted.sort((a, b) => a - b), late: late.sort((a, b) => a - b), serverNow: isoOf(now) };
};

// ------------------------------------------------------------ snapshot

const parseSince = (raw: string | undefined): number => {
  if (raw === undefined) return 0;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) >= SAMPLES) return fail('INPUT_INVALID', 'since must be a sample 0-599');
  return Number(raw);
};

/**
 * GET /api/live/match/:matchId?since=N: recovery when realtime messages are
 * missed. Every stored sample from N for every slot (null gaps), the phase
 * and confirmedThrough from server time. Readable without signing in.
 */
export const liveSnapshot = async (deps: Deps, matchId: string, sinceRaw: string | undefined): Promise<LiveMatchSnapshot> => {
  const since = parseSince(sinceRaw);
  const match = LIVE_MATCH_ID.test(matchId) ? await readMatch(deps, matchId) : null;
  if (!match) return fail('NOT_FOUND', 'That match does not exist.');
  const now = deps.clock.now();
  const userId = liveSeatOf(deps);
  const stored = await Promise.all(match.slots.map((_, slot) => readSlotInputs(deps.redis, matchId, slot)));
  const inputs = stored.map((samples, slot) => {
    const held = [...samples.keys()].filter((sample) => sample >= since);
    const top = held.length > 0 ? Math.max(...held) : since - 1;
    const directions: (number | null)[] = [];
    const builds: number[] = [];
    for (let sample = since; sample <= top; sample += 1) {
      const value = samples.get(sample);
      directions.push(value ? value.direction : null);
      if (value?.build) builds.push(sample);
    }
    return { slot, from: since, directions, builds };
  });
  return {
    ...liveTiming(match, now),
    phase: livePhase(match.roundStartMs, now),
    players: playersOf(match, userId),
    inputs,
    confirmedThrough: confirmedThrough(match.roundStartMs, now),
  };
};

// ------------------------------------------------------------ results

/** Places with ties sharing a place (1 + players strictly higher); ties keep slot order. */
export const standingsOf = (summaries: readonly LiveSlotSummary[], match: LiveMatchRecord): LiveStanding[] =>
  [...summaries]
    .sort((a, b) => b.score - a.score || a.slot - b.slot)
    .map((summary) => ({
      ...summary,
      displayName: match.slots[summary.slot]?.displayName ?? seatName(match.matchId, summary.slot),
      place: 1 + summaries.filter((other) => other.score > summary.score).length,
    }));

/** Every slot's 600 samples, null where no input arrived (final after its deadline). */
const framesOf = async (deps: Deps, match: LiveMatchRecord): Promise<(InputSample | null)[][]> => {
  const stored = await Promise.all(match.slots.map((_, slot) => readSlotInputs(deps.redis, match.matchId, slot)));
  return stored.map((samples) => Array.from({ length: SAMPLES }, (_, sample) => samples.get(sample) ?? null));
};

/**
 * The match result: the stored one, or computed by replaying every slot's
 * inputs on the frozen manifest and stored once (set-if-absent, so every
 * concurrent caller ends with the same result). `stored` is true only for
 * the call that wrote it.
 */
export const ensureLiveResult = async (
  deps: Deps,
  engine: LiveScorer,
  match: LiveMatchRecord
): Promise<{ result: StoredLiveResult; stored: boolean }> => {
  const existing = await readLiveResult(deps, match.matchId);
  if (existing) return { result: existing, stored: false };
  let result: StoredLiveResult;
  if (match.slots.length === 0) {
    result = { matchId: match.matchId, dayKey: match.dayKey, standings: [], finalStateHash: '' };
  } else {
    const loaded = await loadChallenge(deps, match.challengeId);
    if (!loaded.ok || loaded.record.manifest.contentHash !== match.contentHash) {
      return fail('CHALLENGE_UNAVAILABLE', UNAVAILABLE_MESSAGES[loaded.ok ? 'MANIFEST_INVALID' : loaded.reason]);
    }
    const replay = engine.replayLiveMatch(loaded.record.manifest, await framesOf(deps, match));
    const slots = replay.ok ? replay.summaries.map((s) => s.slot).sort((a, b) => a - b).join() : '';
    if (!replay.ok || slots !== match.slots.map((_, i) => i).join()) {
      deps.log.event({ action: 'live.result', status: 'error', dayKey: match.dayKey, error: replay.ok ? 'slot mismatch' : replay.reason });
      return fail('CHALLENGE_UNAVAILABLE', 'This match could not be scored.');
    }
    result = {
      matchId: match.matchId,
      dayKey: match.dayKey,
      // Stored without names: they are read from the match record, so a deleted
      // player's tombstone shows wherever the result is served.
      standings: standingsOf(replay.summaries, match).map((standing) => ({ ...standing, displayName: '' })),
      finalStateHash: replay.finalStateHash,
    };
  }
  if (await putLiveResultOnce(deps.redis, result, match.roundStartMs)) return { result, stored: true };
  return { result: (await readLiveResult(deps, match.matchId)) ?? result, stored: false };
};

/** The stored result with each seat's current display name (a tombstone after deletion). */
export const namedResult = (result: StoredLiveResult, match: LiveMatchRecord): StoredLiveResult => ({
  ...result,
  standings: result.standings.map((standing) => ({
    ...standing,
    displayName: match.slots[standing.slot]?.displayName ?? seatName(match.matchId, standing.slot),
  })),
});

/** Records one slot's score on the daily leaderboard (idempotent). Tombstones and guests (D-046) are never recorded. */
const recordSlot = async (deps: Deps, match: LiveMatchRecord, result: StoredLiveResult, slot: number): Promise<void> => {
  const seat = match.slots[slot];
  const standing = result.standings.find((s) => s.slot === slot);
  if (!seat || !standing || isLiveTombstone(seat.userId) || isGuestSeat(seat.userId)) return;
  const outcome = await recordLiveScore(deps, {
    day: match.dayKey,
    userId: seat.userId,
    sourceId: liveSourceId(match.matchId, slot),
    score: standing.score,
    bestHaul: standing.bestHaul,
    bridgesBuilt: standing.bridgesBuilt,
    challengeId: match.challengeId,
    seat: { matchId: match.matchId, slot },
  });
  if (outcome.status === 'conflict') throw new Error('live score kept conflicting');
};

/** Records every slot; one player's failure does not stop the others (they retry on their own call or the sweep). */
const recordAll = async (deps: Deps, match: LiveMatchRecord, result: StoredLiveResult): Promise<number> => {
  let failed = 0;
  for (const [slot] of match.slots.entries()) {
    try {
      await recordSlot(deps, match, result, slot);
    } catch {
      failed += 1;
      deps.log.event({ action: 'live.record', status: 'error', dayKey: match.dayKey, error: 'slot not recorded' });
    }
  }
  return failed;
};

/**
 * POST /api/live/result { matchId }. After resultAt: computes the result
 * once (or reads it), records scores (the storing call records every slot
 * and broadcasts { t:'result' }; every caller also records its own slot),
 * and answers with the standings plus `me` for a caller in the match. A
 * guest's `me` (D-046) is its match score only: never a daily best or rank.
 */
export const liveResult = async (deps: Deps, engine: LiveScorer, body: unknown): Promise<LiveResultResponse> => {
  const player = requireLivePlayer(deps);
  const userId = player.seatId;
  const { matchId } = parseMatchRequest(body);
  const match = await readMatch(deps, matchId);
  if (!match) return fail('NOT_FOUND', 'That match does not exist.');
  const now = deps.clock.now();
  const resultAt = liveResultAt(match.roundStartMs);
  if (now < resultAt) return fail('RUN_TOO_EARLY', 'The match result is not ready yet.', resultAt - now);

  const { result, stored } = await ensureLiveResult(deps, engine, match);
  const slot = match.slots.findIndex((seat) => seat.userId === userId);
  if (stored) {
    await recordAll(deps, match, result);
    deps.log.event({ action: 'live.result', status: 'ok', dayKey: match.dayKey });
    await broadcast(deps, matchId, { t: 'result', matchId });
  } else if (slot >= 0) {
    try {
      await recordSlot(deps, match, result, slot);
    } catch {
      return fail('VERIFICATION_BUSY', 'Your score is being recorded. Try again shortly.', BUSY_RETRY_MS);
    }
  }

  let me: LiveResultResponse['me'] = null;
  const mine = result.standings.find((s) => s.slot === slot);
  if (slot >= 0 && mine && player.guest) {
    const { participants } = await readStanding(deps, match.dayKey, undefined);
    me = { slot, score: mine.score, personalBest: mine.score, improved: false, dailyRank: null, participants, guest: true };
  } else if (slot >= 0 && mine) {
    const [best, standing] = await Promise.all([readBest(deps, match.dayKey, userId), readStanding(deps, match.dayKey, userId)]);
    const ranked = best !== null && !best.excluded;
    me = {
      slot,
      score: mine.score,
      personalBest: ranked ? best.score : mine.score,
      improved: ranked && best.runId === liveSourceId(matchId, slot),
      dailyRank: standing.rank,
      participants: standing.participants,
      guest: false,
    };
  }
  return { ...namedResult(result, match), me };
};

/**
 * Safety net for the watchdog (A50 wires it): computes and records results
 * for the finished rounds of the last `lookbackRounds` minutes, so players
 * who never asked for their result are still ranked. Idempotent.
 */
export const settleFinishedRounds = async (
  deps: Deps,
  engine: LiveScorer,
  now: number,
  lookbackRounds = 10
): Promise<{ matches: number; failed: number }> => {
  let matches = 0;
  let failed = 0;
  const latest = Math.floor(now / LIVE_RULES.roundCadenceMs) * LIVE_RULES.roundCadenceMs;
  for (let i = 0; i <= lookbackRounds; i += 1) {
    const start = latest - i * LIVE_RULES.roundCadenceMs;
    if (now < liveResultAt(start)) continue;
    for (const room of await readRoundRooms(deps.redis, start)) {
      const match = await readMatch(deps, room.matchId);
      if (!match || match.slots.length === 0) continue;
      try {
        const { result, stored } = await ensureLiveResult(deps, engine, match);
        failed += await recordAll(deps, match, result);
        if (stored) await broadcast(deps, match.matchId, { t: 'result', matchId: match.matchId });
        matches += 1;
      } catch {
        failed += 1;
      }
    }
  }
  return { matches, failed };
};

// ------------------------------------------------------------ data deletion

export const FORGET_MATCHES_PER_REQUEST = 100;

type Forgotten = { kind: 'removed' | 'tombstoned'; match: LiveMatchRecord } | { kind: 'none' };

/**
 * Removes a deleted player's identity from one match. In the lobby (until
 * joining closes) the seat is freed like a leave, compacting later seats.
 * Once the roster is final the seat keeps its slot and stored inputs, so
 * the replay and everyone else's standings are unchanged, but its user ID
 * and name become a tombstone. Watching the match key makes a concurrent
 * score record for that seat retry and then skip it.
 */
const forgetSeat = async (deps: Deps, userId: string, matchId: string, now: number): Promise<void> => {
  const result = await withTransaction<Forgotten>(deps.redis, [LiveKeys.match(matchId)], async () => {
    const match = await readMatch(deps, matchId);
    const slot = match ? match.slots.findIndex((seat) => seat.userId === userId) : -1;
    if (!match || slot < 0) return abort({ kind: 'none' });
    if (now <= liveJoinClosesAt(match.roundStartMs)) {
      const removed: LiveMatchRecord = { ...match, slots: match.slots.filter((_, i) => i !== slot) };
      return commit<Forgotten>({ kind: 'removed', match: removed }, (tx) => putMatch(tx, removed));
    }
    const tombstoned: LiveMatchRecord = {
      ...match,
      slots: match.slots.map((seat, i) =>
        i === slot ? { userId: liveTombstoneId(i), displayName: LIVE_TOMBSTONE_NAME, joinedAt: seat.joinedAt } : seat
      ),
    };
    return commit<Forgotten>({ kind: 'tombstoned', match: tombstoned }, (tx) => putMatch(tx, tombstoned));
  }, { maxRetries: 6 });
  if (result.status === 'conflict') throw new Error('live match kept conflicting');
  const outcome = result.value;
  if (outcome.kind !== 'none' && now < liveFinishAt(outcome.match.roundStartMs)) await broadcastRoster(deps, outcome.match);
};

/**
 * "Delete my data" for live play: the current pointer, then every match the
 * player held a seat in (newest first, at most `maxMatches` per call; the
 * seat index is the progress marker), then the index itself. Inputs carry
 * no identity and stay with their slot. Idempotent.
 */
export const forgetLivePlayer = async (
  deps: Deps,
  userId: string,
  maxMatches = FORGET_MATCHES_PER_REQUEST
): Promise<{ processed: number; remaining: number }> => {
  const now = deps.clock.now();
  await deps.redis.del(LiveKeys.current(userId));
  const index = LiveKeys.userMatches(userId);
  const members = (await deps.redis.zRange(index, 0, -1, { reverse: true })).map((row) => row.member);
  const batch = members.slice(0, Math.max(0, maxMatches));
  for (const matchId of batch) {
    await forgetSeat(deps, userId, matchId, now);
    await deps.redis.zRem(index, [matchId]);
  }
  const remaining = members.length - batch.length;
  if (remaining === 0) await deps.redis.del(index);
  return { processed: batch.length, remaining };
};
