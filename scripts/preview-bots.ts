/**
 * preview-bots: computer players for the preview's live races (harness only,
 * demo/motion-depth), so a local race always has rivals.
 *
 * Each bot is a distinct signed-in user ("Maple bot", "Birch bot", ...)
 * that plays exactly like a client, through the preview's real /api/live
 * routes with its own `u=` cookie: it joins the next round
 * (POST /api/live/join), takes its seat from the match snapshot once joining
 * closes, sends one direction (and maybe a build press) per 100 ms sample in
 * batches every 200 ms (POST /api/live/inputs), hears everyone else's inputs
 * on the match's realtime channel (polling the snapshot as a gap filler, or
 * instead when realtime is refused), and asks for the server-verified result
 * after the round (POST /api/live/result). The server broadcasts its roster
 * and inputs to every page like anyone's, replays its inputs with the
 * shared engine and ranks it on the daily leaderboard: bots send only input.
 *
 * Its choices come from preview-bot-policy.ts, fed a local bb-live-1 game
 * stepped like a client's prediction: a base game advanced through samples
 * that are final for every slot (heard, or past sampleFinalAt and missing),
 * then cloned and run forward to the sample being decided, with every
 * unheard sample repeating that slot's last direction.
 *
 * A live match lasts as long as the round cadence, so one player can race
 * every other round. Two crews take turns so every round has bots: crew A
 * (Maple, Birch, Cedar, Aspen, Willow, Alder, Spruce) races rounds starting
 * on even minutes, crew B (Hazel, Rowan, Larch, Poplar, Juniper, Linden,
 * Hemlock) odd ones. `count` bots of the round's crew join it as soon as its
 * joining opens and rejoin every round of theirs while enabled.
 *
 * Errors back off (with one log line per new reason, none per retry), the
 * loop timer is unref'd, and `stop()` ends everything.
 */
import type { ApiError } from '../src/shared/contracts/api.ts';
import type { InputSample } from '../src/shared/contracts/engine.ts';
import {
  LIVE_RULES,
  nextRoundStart,
  sampleDeadline,
  sampleFinalAt,
  type LiveGame,
  type LiveInputAck,
  type LiveInputBatch,
  type LiveJoinResponse,
  type LiveMatchSnapshot,
  type LiveResultResponse,
} from '../src/shared/contracts/live.ts';
import type { DailyManifest } from '../src/shared/contracts/manifest.ts';
import { RULES, RULES_V1 } from '../src/shared/contracts/rules.ts';
import { isoOf, parseIso } from '../src/shared/contracts/time.ts';
import { cloneLiveGame, createLiveGame, stepLiveGame } from '../src/shared/game/live/index.ts';
import { BOT_SKILLS, BotBrain, BotTerrain, hashSeed, isBotSkill, type BotSkill } from './preview-bot-policy.ts';

export type BotSkillSetting = BotSkill | 'mixed';
export const BOT_SKILL_SETTINGS: readonly BotSkillSetting[] = [...BOT_SKILLS, 'mixed'];
export const isBotSkillSetting = (value: unknown): value is BotSkillSetting => value === 'mixed' || isBotSkill(value);
/** One seat in a full room is always left for a person. */
export const MAX_BOTS = LIVE_RULES.maxPlayers - 1;

const RULES_1 = RULES[RULES_V1];
const SAMPLES = RULES_1.inputSamples;
const SAMPLE_TICKS = RULES_1.ticksPerSample;
const IDLE = RULES_1.idleDirection;
const MAX_BATCH = 10;
const LOOP_MS = 50;
const UNKNOWN = -1;
const MISSING = -2;

// ---------------------------------------------------------------- identities

export const BOT_CREWS: readonly (readonly string[])[] = [
  ['Maple', 'Birch', 'Cedar', 'Aspen', 'Willow', 'Alder', 'Spruce'],
  ['Hazel', 'Rowan', 'Larch', 'Poplar', 'Juniper', 'Linden', 'Hemlock'],
];

export type BotUser = { cookie: string; id: string; name: string };
const userFor = (tree: string): BotUser => {
  const key = tree.toLowerCase();
  return { cookie: `bot-${key}`, id: `t2_bot_${key}`, name: `${tree} bot` };
};
/** Every bot of both crews. */
export const BOT_USER_LIST: readonly BotUser[] = BOT_CREWS.flat().map(userFor);
const BOT_USERS = new Map(BOT_USER_LIST.map((user) => [user.cookie, user] as const));
const BOT_IDS = new Set(BOT_USER_LIST.map((user) => user.id));
const BOT_NAMES = new Set(BOT_USER_LIST.map((user) => user.name));

/** The bot signed in by a `u=` cookie value, or null for anyone else. */
export const botUser = (cookie: string): BotUser | null => BOT_USERS.get(cookie) ?? null;
export const isBotUserId = (userId: string): boolean => BOT_IDS.has(userId);

/** Which crew races the round starting at `startMs`. */
export const crewOf = (startMs: number): number => Math.floor(startMs / LIVE_RULES.roundCadenceMs) % BOT_CREWS.length;

/** The skill of bot `seat` under a setting (mixed cycles easy, normal, hard). */
export const skillFor = (setting: BotSkillSetting, seat: number): BotSkill => (setting === 'mixed' ? BOT_SKILLS[seat % BOT_SKILLS.length]! : setting);

// ---------------------------------------------------------------- host

export type BotHost = {
  /** One request through the preview's real /api routes, signed in by the `u=` cookie value. */
  request(cookie: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  /** Every realtime message a page on `channel` would get; null when realtime is refused. Returns an unsubscribe. */
  subscribe(channel: string, listener: (message: unknown) => void): (() => void) | null;
  /** The server clock. */
  now(): number;
  /** Today's daily as the server stores it (null before it is seeded). */
  manifest(): DailyManifest | null;
  log(line: string): void;
};

export type BotStanding = { name: string; score: number; place: number; bot: boolean };
export type BotRace = { matchId: string; startAt: string; standings: BotStanding[] };

export type BotsStatus = {
  count: number;
  skill: BotSkillSetting;
  /** The next round's bots (its crew's first `count`), and whether each holds its seat yet. */
  bots: { name: string; skill: BotSkill; seated: boolean }[];
  nextRoundAt: string;
  joinClosesAt: string;
  /** Bots in a round under way. */
  racing: { name: string; skill: BotSkill; matchId: string }[];
  /** The latest server result a bot received. */
  lastRace: BotRace | null;
};

// ---------------------------------------------------------------- one match

const errorOf = (body: unknown): ApiError | null =>
  typeof body === 'object' && body !== null && typeof (body as ApiError).code === 'string' ? (body as ApiError) : null;

/**
 * One bot's view of one match: every slot's samples as far as it knows
 * them, the base game (through samples final for everyone) and its own
 * samples on their way to the server.
 */
class BotMatch {
  readonly id: string;
  readonly channel: string;
  readonly contentHash: string;
  readonly startAtMs: number;
  readonly joinClosesAtMs: number;
  readonly finishAtMs: number;
  readonly resultAtMs: number;
  slot = -1;
  players = 0;
  brain: BotBrain | null = null;
  base: LiveGame | null = null;
  baseSample = 0;
  private manifest: DailyManifest | null = null;
  private known: Int16Array[] = [];
  private builds: Uint8Array[] = [];
  /** Own samples: 0 not decided, 1 sent but not acknowledged, 2 final. */
  private own = new Uint8Array(SAMPLES);
  nextOwn = 0;
  private finalThrough = -1;
  lastPostAt = Number.NEGATIVE_INFINITY;
  inFlight = 0;
  lastPollAt = Number.NEGATIVE_INFINITY;
  polling = false;
  unsubscribe: (() => void) | null = null;

  constructor(join: LiveJoinResponse) {
    this.id = join.matchId;
    this.channel = join.channel;
    this.contentHash = join.contentHash;
    this.startAtMs = parseIso(join.startAt) ?? 0;
    this.joinClosesAtMs = parseIso(join.joinClosesAt) ?? 0;
    this.finishAtMs = parseIso(join.finishAt) ?? 0;
    this.resultAtMs = parseIso(join.resultAt) ?? 0;
  }

  get started(): boolean {
    return this.base !== null;
  }

  /** The roster is final: seat, players and a fresh game. */
  begin(manifest: DailyManifest, players: number, slot: number, brain: BotBrain): void {
    this.manifest = manifest;
    this.players = players;
    this.slot = slot;
    this.brain = brain;
    this.known = Array.from({ length: players }, () => new Int16Array(SAMPLES).fill(UNKNOWN));
    this.builds = Array.from({ length: players }, () => new Uint8Array(SAMPLES));
    this.base = createLiveGame(manifest, players);
    this.baseSample = 0;
  }

  private sampleFor(slot: number, sample: number): InputSample | null {
    const direction = this.known[slot]![sample]!;
    return direction < 0 ? null : { sample, direction, build: this.builds[slot]![sample] === 1 };
  }

  private stepSample(game: LiveGame, sample: number): void {
    const samples = Array.from({ length: this.players }, (_, slot) => this.sampleFor(slot, sample));
    stepLiveGame(game, samples);
    for (let i = 1; i < SAMPLE_TICKS; i += 1) stepLiveGame(game, []);
  }

  private isFinal(slot: number, sample: number): boolean {
    return slot === this.slot ? this.own[sample] === 2 : this.known[slot]![sample] !== UNKNOWN;
  }

  /** The base game runs on through every sample now final for every slot. */
  advanceBase(): void {
    const base = this.base;
    if (!base) return;
    while (this.baseSample < SAMPLES) {
      for (let slot = 0; slot < this.players; slot += 1) if (!this.isFinal(slot, this.baseSample)) return;
      this.stepSample(base, this.baseSample);
      this.baseSample += 1;
    }
  }

  /** A sample the base already used changed (a message later than its deadline): replay from the start. */
  private rebase(): void {
    if (!this.manifest) return;
    const through = this.baseSample;
    this.base = createLiveGame(this.manifest, this.players);
    for (let sample = 0; sample < through; sample += 1) this.stepSample(this.base, sample);
  }

  /** The prediction at sample `sample`'s tick, before it is read. */
  predict(sample: number): LiveGame {
    const game = cloneLiveGame(this.base!);
    for (let s = this.baseSample; s < sample; s += 1) this.stepSample(game, s);
    return game;
  }

  /** Records what the server holds (or has made final as missing). Returns true if the base needs a replay. */
  private store(slot: number, sample: number, direction: number | null, build: boolean): boolean {
    const row = this.known[slot];
    if (!row || sample < 0 || sample >= SAMPLES) return false;
    const next = direction === null ? MISSING : direction;
    const nextBuild = direction !== null && build ? 1 : 0;
    const used = sample < this.baseSample && (row[sample] !== next || this.builds[slot]![sample] !== nextBuild);
    row[sample] = next;
    this.builds[slot]![sample] = nextBuild;
    if (slot === this.slot) this.own[sample] = 2;
    return used;
  }

  /** A realtime { t: 'inputs' } run. */
  applyRun(slot: number, from: number, directions: readonly (number | null)[], builds: readonly number[], confirmedThrough = -1): void {
    if (!this.started || slot < 0 || slot >= this.players) return;
    const pressed = new Set(builds);
    let replay = false;
    directions.forEach((direction, i) => {
      const sample = from + i;
      if (direction === null && sample > confirmedThrough) return;
      replay = this.store(slot, sample, direction, pressed.has(sample)) || replay;
    });
    if (replay) this.rebase();
  }

  applySnapshot(snapshot: LiveMatchSnapshot): void {
    for (const run of snapshot.inputs) this.applyRun(run.slot, run.from, run.directions, run.builds, snapshot.confirmedThrough);
  }

  /** Past sampleFinalAt, a sample nobody heard is final as missing (the server repeats the last direction). */
  finalize(now: number): void {
    if (!this.started) return;
    const through = Math.min(SAMPLES - 1, Math.floor((now - sampleFinalAt(this.startAtMs, 0)) / 100));
    for (let sample = this.finalThrough + 1; sample <= through; sample += 1) {
      for (let slot = 0; slot < this.players; slot += 1) {
        if (slot === this.slot) {
          if (this.own[sample] !== 2) {
            this.known[slot]![sample] = MISSING;
            this.builds[slot]![sample] = 0;
            this.own[sample] = 2;
          }
        } else if (this.known[slot]![sample] === UNKNOWN) {
          this.known[slot]![sample] = MISSING;
        }
      }
    }
    this.finalThrough = Math.max(this.finalThrough, through);
  }

  /** Decides every own sample now due (sample k is read on tick 3k, due once more than 3k ticks have run). */
  recordDue(now: number): void {
    const brain = this.brain;
    if (!brain || !this.base) return;
    const elapsed = now - this.startAtMs;
    const due = elapsed > 0 ? Math.min(SAMPLES * SAMPLE_TICKS, Math.floor((elapsed * 30) / 1000)) : 0;
    while (this.nextOwn < SAMPLES && this.nextOwn * SAMPLE_TICKS < due) {
      const sample = this.nextOwn;
      this.nextOwn += 1;
      if (now > sampleDeadline(this.startAtMs, sample) - 50) {
        // Too late to send (a stall or a clock jump): final as missing.
        this.known[this.slot]![sample] = MISSING;
        this.builds[this.slot]![sample] = 0;
        this.own[sample] = 2;
        continue;
      }
      const decision = brain.decide(this.predict(sample), sample);
      this.known[this.slot]![sample] = decision.direction;
      this.builds[this.slot]![sample] = decision.build ? 1 : 0;
      this.own[sample] = 1;
    }
  }

  /** The batch to send now (every unacknowledged own sample whose deadline is ahead, up to 10), or null. */
  take(now: number): LiveInputBatch | null {
    if (now - this.lastPostAt < LIVE_RULES.inputBatchMs || this.inFlight >= 2) return null;
    let from = -1;
    for (let sample = 0; sample < this.nextOwn; sample += 1) {
      if (this.own[sample] === 1 && now <= sampleDeadline(this.startAtMs, sample) - 20) {
        from = sample;
        break;
      }
    }
    if (from < 0) return null;
    const to = Math.min(this.nextOwn - 1, from + MAX_BATCH - 1);
    const directions: number[] = [];
    const builds: number[] = [];
    for (let sample = from; sample <= to; sample += 1) {
      const direction = this.known[this.slot]![sample]!;
      directions.push(direction < 0 ? IDLE : direction);
      if (this.builds[this.slot]![sample] === 1) builds.push(sample);
    }
    this.lastPostAt = now;
    this.inFlight += 1;
    return { matchId: this.id, from, directions, builds };
  }

  acknowledge(batch: LiveInputBatch, ack: LiveInputAck): void {
    const end = batch.from + batch.directions.length;
    for (const sample of ack.accepted) if (sample >= batch.from && sample < end) this.own[sample] = 2;
    let replay = false;
    for (const sample of ack.late) if (sample >= batch.from && sample < end) replay = this.store(this.slot, sample, null, false) || replay;
    if (replay) this.rebase();
  }

  /** The earliest sample some slot has not settled (where a snapshot poll starts). */
  firstUnsettled(): number {
    return Math.min(SAMPLES - 1, this.baseSample);
  }
}

// ---------------------------------------------------------------- one bot

type Phase = 'idle' | 'lobby' | 'racing' | 'scoring';

class BotPlayer {
  readonly user: BotUser;
  readonly crew: number;
  readonly seat: number;
  phase: Phase = 'idle';
  match: BotMatch | null = null;
  busy: Promise<void> | null = null;
  private retryAt = 0;
  private failures = 0;
  private lastReason = '';
  private epoch = 0;
  private readonly bots: BotCrewInternals;

  constructor(bots: BotCrewInternals, crew: number, seat: number) {
    this.bots = bots;
    this.crew = crew;
    this.seat = seat;
    this.user = userFor(BOT_CREWS[crew]![seat]!);
  }

  get skill(): BotSkill {
    return skillFor(this.bots.skill(), this.seat);
  }

  get enabled(): boolean {
    return this.seat < this.bots.count();
  }

  /** Drops whatever it was doing (a new platform, or stopping); answers still on the way are ignored. */
  reset(): void {
    this.epoch += 1;
    this.match?.unsubscribe?.();
    this.match = null;
    this.phase = 'idle';
    this.busy = null;
    this.retryAt = 0;
    this.failures = 0;
  }

  private get host(): BotHost {
    return this.bots.host;
  }

  private request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    return this.host.request(this.user.cookie, method, path, body).catch(() => ({ status: 503, body: null }));
  }

  /** Runs one async step at a time; its answer is dropped if the bot was reset meanwhile. */
  private run(work: (epoch: number) => Promise<void>): Promise<void> {
    const epoch = this.epoch;
    const promise = work(epoch)
      .catch((error: unknown) => this.trouble('error', error instanceof Error ? error.message : String(error), 5_000))
      .finally(() => {
        if (this.epoch === epoch) this.busy = null;
      });
    this.busy = promise;
    return promise;
  }

  /** Backs off and says why once (not on every retry). */
  private trouble(what: string, reason: string, waitMs: number): void {
    this.failures += 1;
    this.retryAt = this.host.now() + waitMs;
    const line = `${what}: ${reason}`;
    if (line !== this.lastReason) {
      this.lastReason = line;
      this.host.log(`${this.user.name} could not ${line} (retrying quietly)`);
    }
  }

  private recovered(): void {
    this.failures = 0;
    this.lastReason = '';
  }

  private backoff(error: ApiError | null): number {
    return Math.max(error?.retryAfterMs ?? 0, Math.min(60_000, 2_000 * 2 ** Math.min(5, this.failures)));
  }

  private drop(): void {
    this.match?.unsubscribe?.();
    this.match = null;
    this.phase = 'idle';
  }

  /** One pass of the loop. Returns the async step it started or is waiting on, if any. */
  step(now: number): Promise<void> | null {
    if (this.busy) return this.busy;
    switch (this.phase) {
      case 'idle': {
        if (!this.enabled || now < this.retryAt) return null;
        if (crewOf(nextRoundStart(now)) !== this.crew) return null;
        return this.run((epoch) => this.join(epoch));
      }
      case 'lobby': {
        const match = this.match!;
        if (now >= match.finishAtMs) {
          this.phase = 'scoring';
          return null;
        }
        if (now < this.retryAt) return null;
        if (!this.enabled && now < match.joinClosesAtMs - 250) return this.run((epoch) => this.leave(epoch));
        if (now > match.joinClosesAtMs) return this.run((epoch) => this.begin(epoch));
        return null;
      }
      case 'racing':
        this.race(now);
        return null;
      case 'scoring':
        // A result that will not come (the service stays down) is let go after a minute.
        if (now > this.match!.resultAtMs + 60_000) {
          this.drop();
          return null;
        }
        if (now < this.retryAt || now < this.match!.resultAtMs) return null;
        return this.run((epoch) => this.score(epoch));
    }
  }

  private async join(epoch: number): Promise<void> {
    const response = await this.request('POST', '/api/live/join', {});
    if (epoch !== this.epoch) return;
    if (response.status !== 200) {
      const error = errorOf(response.body);
      this.trouble('join', error ? `${error.code} ${error.message}` : `HTTP ${response.status}`, this.backoff(error));
      return;
    }
    this.recovered();
    const match = new BotMatch(response.body as LiveJoinResponse);
    this.match = match;
    this.phase = 'lobby';
    match.unsubscribe = this.host.subscribe(match.channel, (message) => {
      if (epoch === this.epoch && this.match === match) this.hear(match, message);
    });
  }

  private async leave(epoch: number): Promise<void> {
    const match = this.match!;
    const response = await this.request('POST', '/api/live/leave', { matchId: match.id });
    if (epoch !== this.epoch) return;
    // Left, or too late to leave (then it simply races this one out); anything else tries again shortly.
    const code = errorOf(response.body)?.code;
    if (response.status === 200 || code === 'NOT_FOUND') this.drop();
    else if (code !== 'CONFLICT') this.retryAt = this.host.now() + 1_000;
  }

  /** Leaves its seat if it holds one in a round other than `start` that has not closed yet. */
  async leaveUnless(start: number): Promise<void> {
    if (this.busy) await this.busy;
    const match = this.match;
    if (this.phase !== 'lobby' || !match || match.startAtMs === start || this.host.now() >= match.joinClosesAtMs - 250) return;
    await this.run((epoch) => this.leave(epoch));
  }

  /** Joining has closed: the snapshot says which seat is ours and how many race. */
  private async begin(epoch: number): Promise<void> {
    const match = this.match!;
    const response = await this.request('GET', `/api/live/match/${match.id}`);
    if (epoch !== this.epoch) return;
    if (response.status !== 200) {
      const error = errorOf(response.body);
      if (error?.code === 'NOT_FOUND') this.drop();
      else this.trouble('read its match', error ? error.code : `HTTP ${response.status}`, 500);
      return;
    }
    const snapshot = response.body as LiveMatchSnapshot;
    const mine = snapshot.players.find((player) => player.isMe);
    const manifest = this.host.manifest();
    if (!mine) {
      this.drop();
      return;
    }
    if (!manifest || manifest.contentHash !== match.contentHash) {
      // The map changed under the match: the seat stays (the beaver stands still) and it waits for the result.
      this.phase = 'scoring';
      return;
    }
    const brain = new BotBrain({
      manifest,
      slot: mine.slot,
      skill: this.skill,
      seed: hashSeed(`${match.id}:${this.user.id}`),
      terrain: this.bots.terrain(manifest),
    });
    match.begin(manifest, snapshot.players.length, mine.slot, brain);
    match.applySnapshot(snapshot);
    match.lastPollAt = this.host.now();
    this.phase = 'racing';
  }

  private hear(match: BotMatch, message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const m = message as { t?: unknown; slot?: unknown; from?: unknown; d?: unknown; b?: unknown };
    if (m.t === 'inputs' && Number.isInteger(m.slot) && Number.isInteger(m.from) && Array.isArray(m.d) && Array.isArray(m.b)) {
      match.applyRun(m.slot as number, m.from as number, m.d as number[], m.b as number[]);
    }
  }

  /** The race under way: settle what is final, decide what is due, send a batch, fill gaps. */
  private race(now: number): void {
    const match = this.match!;
    match.finalize(now);
    match.recordDue(now);
    match.advanceBase();
    const batch = match.take(now);
    if (batch) this.bots.track(this.send(match, batch));
    const pollEvery = match.unsubscribe ? 1_000 : 300;
    if (!match.polling && now - match.lastPollAt >= pollEvery && now < match.finishAtMs + 2_000) this.bots.track(this.poll(match));
    if (now >= match.resultAtMs) this.phase = 'scoring';
  }

  private async send(match: BotMatch, batch: LiveInputBatch): Promise<void> {
    const epoch = this.epoch;
    const response = await this.request('POST', '/api/live/inputs', batch);
    match.inFlight = Math.max(0, match.inFlight - 1);
    if (epoch !== this.epoch || this.match !== match) return;
    if (response.status === 200) {
      match.acknowledge(batch, response.body as LiveInputAck);
      return;
    }
    const code = errorOf(response.body)?.code;
    // The match is gone (a new platform): stop racing it. Anything else retries with the next batch.
    if (code === 'NOT_FOUND' || code === 'RUN_OWNER_MISMATCH') this.drop();
  }

  private async poll(match: BotMatch): Promise<void> {
    const epoch = this.epoch;
    match.polling = true;
    match.lastPollAt = this.host.now();
    const response = await this.request('GET', `/api/live/match/${match.id}?since=${match.firstUnsettled()}`);
    match.polling = false;
    if (epoch !== this.epoch || this.match !== match || response.status !== 200) return;
    match.applySnapshot(response.body as LiveMatchSnapshot);
  }

  private async score(epoch: number): Promise<void> {
    const match = this.match!;
    const response = await this.request('POST', '/api/live/result', { matchId: match.id });
    if (epoch !== this.epoch) return;
    if (response.status === 200) {
      this.recovered();
      this.bots.reported(match, response.body as LiveResultResponse);
      this.drop();
      return;
    }
    const error = errorOf(response.body);
    if (error?.retryable) {
      this.retryAt = this.host.now() + Math.max(300, error.retryAfterMs ?? 500);
      return;
    }
    this.trouble('get its result', error ? error.code : `HTTP ${response.status}`, 0);
    this.drop();
  }
}

// ---------------------------------------------------------------- the crews

type BotCrewInternals = {
  host: BotHost;
  count(): number;
  skill(): BotSkillSetting;
  terrain(manifest: DailyManifest): BotTerrain;
  track(work: Promise<void>): void;
  reported(match: BotMatch, result: LiveResultResponse): void;
};

export type BotsOptions = { count: number; skill: BotSkillSetting; /** Run the loop on a timer (default true); tests call pump(). */ autoStart?: boolean };

export type Bots = ReturnType<typeof createBots>;

export const createBots = (host: BotHost, options: BotsOptions) => {
  let count = Math.max(0, Math.min(MAX_BOTS, Math.floor(options.count)));
  let skill: BotSkillSetting = options.skill;
  let lastRace: BotRace | null = null;
  const terrains = new Map<string, BotTerrain>();
  const pending = new Set<Promise<void>>();
  const track = (work: Promise<void> | null): void => {
    if (!work || pending.has(work)) return;
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  const internals: BotCrewInternals = {
    host,
    count: () => count,
    skill: () => skill,
    terrain: (manifest) => {
      let terrain = terrains.get(manifest.contentHash);
      if (!terrain) {
        if (terrains.size > 8) terrains.clear();
        terrain = new BotTerrain(manifest);
        terrains.set(manifest.contentHash, terrain);
      }
      return terrain;
    },
    track,
    reported: (match, result) => {
      const startAt = isoOf(match.startAtMs);
      if (lastRace && lastRace.matchId === result.matchId) return;
      if (lastRace && lastRace.startAt > startAt) return;
      lastRace = {
        matchId: result.matchId,
        startAt,
        standings: result.standings.map((s) => ({ name: s.displayName, score: s.score, place: s.place, bot: BOT_NAMES.has(s.displayName) })),
      };
    },
  };
  const crews = BOT_CREWS.map((crew, c) => crew.map((_, seat) => new BotPlayer(internals, c, seat)));
  const everyone = crews.flat();

  const loop = (): void => {
    const now = host.now();
    for (const bot of everyone) {
      try {
        track(bot.step(now));
      } catch (error) {
        host.log(`${bot.user.name} stopped a race: ${error instanceof Error ? error.message : String(error)}`);
        bot.reset();
      }
    }
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  const start = (): void => {
    if (timer) return;
    timer = setInterval(loop, LOOP_MS);
    timer.unref();
  };
  if (options.autoStart !== false) start();

  /** Runs the loop until nothing it started is still on the way (at most `rounds` passes). */
  const settle = async (rounds = 4): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) {
      loop();
      if (pending.size === 0) return;
      await Promise.allSettled([...pending]);
    }
  };

  const status = (): BotsStatus => {
    const now = host.now();
    const next = nextRoundStart(now);
    const crew = crews[crewOf(next)]!;
    return {
      count,
      skill,
      bots: crew.slice(0, count).map((bot) => ({ name: bot.user.name, skill: bot.skill, seated: bot.phase === 'lobby' && bot.match?.startAtMs === next })),
      nextRoundAt: isoOf(next),
      joinClosesAt: isoOf(next - LIVE_RULES.joinCloseMs),
      racing: everyone
        .filter((bot) => bot.phase === 'racing' && bot.match !== null && now >= bot.match.startAtMs && now < bot.match.finishAtMs)
        .map((bot) => ({ name: bot.user.name, skill: bot.match!.brain?.skill ?? bot.skill, matchId: bot.match!.id })),
      lastRace,
    };
  };

  return {
    status,
    settle,
    /** One loop pass, awaiting what it started (tests drive the clock themselves). */
    pump: () => settle(1),
    /** New count and/or skill; the next round's crew joins or leaves at once. */
    configure: async (next: { count?: number; skill?: BotSkillSetting }): Promise<void> => {
      if (next.count !== undefined) count = Math.max(0, Math.min(MAX_BOTS, Math.floor(next.count)));
      if (next.skill !== undefined) skill = next.skill;
      await settle();
    },
    /** Before the clock jumps to put round `start` next: bots seated in another round's lobby give their seat up. */
    leaveUnless: async (start: number): Promise<void> => {
      await Promise.all(everyone.map((bot) => bot.leaveUnless(start)));
    },
    /** After a clock jump: rounds that ended are scored and the next round's crew takes its seats. */
    fill: () => settle(6),
    /** A new platform: every bot forgets its matches and joins afresh. */
    reset: (): void => {
      for (const bot of everyone) bot.reset();
      terrains.clear();
      lastRace = null;
    },
    stop: (): void => {
      if (timer) clearInterval(timer);
      timer = null;
      for (const bot of everyone) bot.reset();
    },
  };
};
