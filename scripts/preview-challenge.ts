/**
 * preview-challenge: a local harness for the client. It never makes a
 * Reddit write: the server runs on the in-memory platform fakes.
 *
 *   npm run build
 *   npm run preview                   # real Hono app (createApp) on fake platform
 *   npm run preview -- --mock-api     # bootstrap from a contract fake so /__ctl can force states
 *   npm run preview -- --map mill-creek   # seed a content/dailies map instead of the m0 fixture
 *   PORT=4900 npm run preview -- --mock-api
 *
 * Pages (served from dist/client with a fake `globalThis.devvit`):
 *   http://localhost:4801/splash.html          inline feed card (web view mode: inline)
 *   http://localhost:4801/game.html            expanded shell (web view mode: expanded)
 *   http://localhost:4801/game.html?check=1    M0 platform check
 *
 * Identity: cookie `u=<name>` (default `ann`; `u=none` is logged out;
 * `u=mod` is a moderator). Add `?u=<name>` to a page URL to set the cookie.
 * Every browser also gets a `loid` cookie on its first page (Reddit's
 * logged-out visitor ID, stable per browser), passed to the server as the
 * trusted `loid`: with `u=none` that visitor races live as a guest (D-046).
 * `?loid=<value>` sets it (letters, digits, `.`, `_`, `-`); `?loid=none`
 * removes it, so `u=none` is then logged out with no loid (practice only).
 * The post is a seeded copy of content/fixtures/m0-fixture.json (or the
 * chosen daily) re-materialized for the current UTC day (dayKey, opensAt,
 * closesAt, content hash), stored with the contract's Keys and record
 * types. Bootstrap, run start and abandon are the real A30 routes; other
 * unimplemented routes answer NOT_FOUND.
 *
 * Test controls (local only): GET /__ctl?fail=1&delay=300&offset=-5000
 *   fail=1|0      every /api request answers 503 STORAGE_UNAVAILABLE
 *   delay=<ms>    added latency for /api requests
 *   offset=<ms>   shifts the server clock
 *   map=m0|<daily name>                          reseed the post with another map
 *   post=daily|probe                             the page's post: the seeded daily, or an M0 probe post (no daily)
 *   dayIndex=0|1                                 0 empties the day index (so no practice alternative), 1 restores it
 *   players=<n>                                  seed n ranked players today (paired ties, one unnamed)
 *   archive=1                                    seed three past days: playable, voided, unsupported rules
 *   dropSubmitFor=<user>                         process that user's next submission but lose its response (502)
 *   failSubmitFor=<user>|none                    answer that user's submissions 503 STORAGE_UNAVAILABLE
 *   state=OPEN|GRACE|FINAL|VOID|SCHEDULED|auto   (mock mode) competition state
 *   unavailable=1|0                              (mock mode) bootstrap without a challenge
 *   participants=<n>                             (mock mode) participant count
 * Reply: the current controls plus recorded fake-Reddit calls.
 *
 * Demo levels (demo/motion-depth only): the eight reviewed dailies (the m0
 * fixture and the seven launch dailies in content/dailies) as playable levels.
 *   GET /__levels       { current, levels: [{ n, label, detail }] }
 *   GET /__level?n=1..8 serves level n as today's daily post on a fresh
 *                       in-memory platform (no ranked, practice or live state
 *                       carried over), then answers like /__levels
 * Both send Access-Control-Allow-Origin: * for the demo page. Level 1 is the
 * default on start.
 *
 * Splash buttons emit Devvit effects; the page records them in
 * `globalThis.__fx` and follows expanded-mode requests to the game page
 * (add `?nav=0` to stay on the card). Pages also get `__bbDebug = true`,
 * which enables harness-only switches on game.html: `?autopilot=1` plays
 * the m0 route by itself, `?autopilot=plan` plays any map along the content
 * simulator's best route (planned here and injected as `__bbPlan`), `?fps=30|60|120` fixes Phaser's frame rate, and
 * the finished transcript is left in `globalThis.__bbLastRun`.
 *
 * Live matches (C7, D-037) use the real /api/live routes, scored by the
 * server with the shared engine. Their realtime messages reach pages through
 * the hub in preview-live.ts (an injected shim makes `connectRealtime` work
 * over EventSource). Extra controls:
 *   liveNext=<ms>      shift the server clock so the next live round starts that soon
 *                      (set it before opening pages: they sync their clocks on load)
 *   realtime=0|1       refuse or allow realtime subscriptions (clients fall back to polling)
 *   rtDelay=<ms>       delay every realtime message
 * Pages also accept `?livepilot=chase|east|idle` (deterministic live input).
 *
 * Computer players (demo/motion-depth only, preview-bots.ts): bots ("Maple
 * bot", "Birch bot", ...) that race live rounds through the same /api/live
 * routes and realtime channel as a page, each signed in as its own user,
 * so a local race always has rivals. Three normal bots by default (none
 * when started by the test runner or on PORT=0, so the browser tests keep
 * their own rounds); `--bots <0-7>` and `--bot-skill <skill>` set the start.
 *   GET /__bots                                      { count, skill, bots: [{ name, skill, seated }],
 *                                                      nextRoundAt, joinClosesAt, racing, lastRace }
 *   GET /__bots?count=0..7&skill=easy|normal|hard|mixed   sets them (mixed cycles easy, normal, hard)
 *   GET /__race?in=<6000..55000>                     the next round starts that many ms from now, with
 *                                                    the bots seated: { nextRoundAt, joinClosesAt, bots }
 * Both send Access-Control-Allow-Origin: *. /__race moves the clock like
 * liveNext and, when a person still holds a seat in the round before
 * (which could not end before the new one opens), a further whole round, so
 * nobody is stuck mid-race. Bots move to the new platform on /__level.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, normalize } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createApp } from '../src/server/app.ts';
import { runAutopilot } from '../src/shared/challenges/autopilot.ts';
import { strategiesFor } from '../src/shared/challenges/routes.ts';
import { createTestPlatform } from '../src/server/platform/fakes.ts';
import { ERROR_STATUS, type ApiError, type BootstrapResponse, type ErrorCode } from '../src/shared/contracts/api.ts';
import { parseManifest, postDataFor, withContentHash, type DailyManifest, type DailyPostData } from '../src/shared/contracts/manifest.ts';
import type { Deps, RequestContext } from '../src/shared/contracts/platform.ts';
import { Keys, type BestRecord, type ChallengeRecord, type PostRecord, type PublicationRecord, type Settings } from '../src/shared/contracts/storage.ts';
import { LIVE_RULES, nextRoundStart } from '../src/shared/contracts/live.ts';
import { readMatch, readRoundRooms } from '../src/server/storage/index.ts';
import { BOT_USER_LIST, MAX_BOTS, botUser, createBots, isBotSkillSetting, isBotUserId, type BotSkillSetting } from './preview-bots.ts';
import { createRealtimeHub, realtimeShim } from './preview-live.ts';
import {
  DAY_MS,
  competitionState,
  dayKeyOf,
  dayStartMs,
  dayWindow,
  isoOf,
  type CompetitionState,
} from '../src/shared/contracts/time.ts';

const argv = process.argv.slice(2);
const args = new Set(argv);
const MOCK_API = args.has('--mock-api');
const mapArg = argv.includes('--map') ? (argv[argv.indexOf('--map') + 1] ?? 'm0') : 'm0';
const PORT = Number(process.env.PORT ?? 4801);
const argAfter = (flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
// The browser tests start their own preview (PORT=0, from the test runner): no bots unless asked.
const UNDER_TEST = process.env.PORT === '0' || process.env.NODE_TEST_CONTEXT !== undefined;
const BOTS_AT_START = Math.max(0, Math.min(MAX_BOTS, Number(argAfter('--bots') ?? (UNDER_TEST ? 0 : 3)) || 0));
const BOT_SKILL_AT_START: BotSkillSetting = isBotSkillSetting(argAfter('--bot-skill')) ? (argAfter('--bot-skill') as BotSkillSetting) : 'normal';
const SUBREDDIT = 'beaver_breakaway_dev';
const POST_ID = 't3_preview1';
const DIST = new URL('../dist/client/', import.meta.url);

const ctl = {
  fail: false,
  delay: 0,
  offset: 0,
  state: null as CompetitionState | null,
  unavailable: false,
  participants: 14,
  map: mapArg,
  /** The demo level (1..8) the map was chosen through, or null when chosen by --map or /__ctl. */
  level: null as number | null,
  post: 'daily' as 'daily' | 'probe',
  dropSubmitFor: null as string | null,
  failSubmitFor: null as string | null,
};
const now = (): number => Date.now() + ctl.offset;

// ---------------------------------------------------------------- platform

let platform = createTestPlatform(now());
const contextStore = new AsyncLocalStorage<RequestContext>();
const anonymous: RequestContext = {
  userId: undefined,
  username: undefined,
  postId: POST_ID,
  subredditName: SUBREDDIT,
  postData: undefined,
};
const hub = createRealtimeHub();
const depsFor = (p: typeof platform): Deps => ({
  ...p,
  // Recorded by the fake as before, and delivered to subscribed pages.
  realtime: {
    send: async (channel, message) => {
      await p.realtime.send(channel, message);
      hub.publish(channel, message);
    },
  },
  context: () => contextStore.getStore() ?? anonymous,
});
let game = createApp(depsFor(platform));


type User = { id: string; name: string } | null;
const userFrom = (cookie: string | undefined): User => {
  const value = /(?:^|;\s*)u=([^;]*)/.exec(cookie ?? '')?.[1] ?? 'ann';
  if (value === 'none') return null;
  const name = /^[A-Za-z0-9_-]{1,20}$/.test(value) ? value : 'ann';
  const bot = botUser(name);
  if (bot) return { id: bot.id, name: bot.name };
  return { id: `t2_${name}`, name };
};

/** The browser's logged-out visitor ID (D-046), as Reddit's trusted context would carry it. */
const LOID_VALUE = /^[A-Za-z0-9._-]{1,80}$/;
const loidFrom = (cookie: string | undefined): string | undefined => {
  const value = /(?:^|;\s*)loid=([^;]*)/.exec(cookie ?? '')?.[1];
  return value !== undefined && LOID_VALUE.test(value) ? value : undefined;
};

// ---------------------------------------------------------------- seed

type Seed = { manifest: DailyManifest; postData: DailyPostData; map: string };
let seed: Seed | null = null;

const DAILIES = new URL('../content/dailies/', import.meta.url);

/** The m0 fixture, or a content daily whose file name ends with `-<name>.json`. */
const loadMap = (name: string): DailyManifest => {
  if (name === 'm0') return JSON.parse(readFileSync(new URL('../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')) as DailyManifest;
  const file = readdirSync(DAILIES).find((f) => f.endsWith(`-${name}.json`) || f === `${name}.json`);
  if (!file) throw new Error(`No content daily named ${name} in content/dailies`);
  return JSON.parse(readFileSync(new URL(file, DAILIES), 'utf8')) as DailyManifest;
};

/** Demo levels: the eight reviewed dailies, in launch order, each with a short fact for the picker. */
const LEVELS: readonly { map: string; detail: string }[] = [
  { map: 'm0', detail: 'Three-log bridge halves the walk' },
  { map: 'mill-creek', detail: 'Footbridge or the long pond loop' },
  { map: 'hearth-meadow', detail: 'Timber all round the lodge' },
  { map: 'beaver-fork', detail: 'River forks around your lodge' },
  { map: 'oxbow-bend', detail: 'Long loop or a paid crossing' },
  { map: 'far-grove', detail: 'Best timber behind five logs' },
  { map: 'split-rock', detail: 'Two branches, two bridge prices' },
  { map: 'stepping-stones', detail: 'Island first, then the far bank' },
];
const levelTitles = LEVELS.map((level) => loadMap(level.map).title);

const levelsReply = (): { current: number; levels: { n: number; label: string; detail: string }[] } => ({
  current: ctl.level ?? LEVELS.findIndex((level) => level.map === ctl.map) + 1,
  levels: LEVELS.map((level, i) => ({ n: i + 1, label: `Day ${i + 1} · ${levelTitles[i]}`, detail: level.detail })),
});

/** Switches to level `n` on a fresh in-memory platform: nobody has played it, ranked or practice, live or solo. */
const useLevel = async (n: number): Promise<void> => {
  ctl.map = LEVELS[n - 1]!.map;
  ctl.level = n;
  platform = createTestPlatform(now());
  game = createApp(depsFor(platform));
  seed = null;
  seededPlayers.clear();
  archiveSeeded = '';
  await seedToday();
  // The bots' seats were on the old platform: they join afresh on this one.
  bots.reset();
  await bots.fill();
};

/** The chosen map as today's open challenge, written exactly as the server stores one. */
const seedToday = async (): Promise<Seed> => {
  const day = dayKeyOf(now());
  if (seed?.manifest.dayKey === day && seed.map === ctl.map) return seed;
  const window = dayWindow(day);
  const { contentHash: _old, ...body } = loadMap(ctl.map);
  // A demo level is numbered as its day in the level list.
  const dailyNumber = ctl.level ?? body.dailyNumber;
  const manifest = withContentHash({ ...body, dailyNumber, dayKey: day, opensAt: isoOf(window.opensAt), closesAt: isoOf(window.closesAt) });
  const parsed = parseManifest(JSON.parse(JSON.stringify(manifest)) as unknown);
  if (!parsed.ok) throw new Error(`Seed manifest invalid: ${JSON.stringify(parsed.errors)}`);
  const at = now();
  // Frozen when the day opened, as the 00:00 publisher would (so it is not a late start).
  const challenge: ChallengeRecord = { manifest, frozenAt: window.opensAt, voided: null };
  const post: PostRecord = {
    postId: POST_ID,
    dayKey: day,
    challengeId: manifest.challengeId,
    contentHash: manifest.contentHash,
    rulesVersion: manifest.rulesVersion,
    canonical: true,
    removedAt: null,
  };
  const settings: Settings = { schemaVersion: 1, publishingEnabled: false, launchDay: day, initializedAt: at };
  platform.clock.set(at);
  await platform.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify(challenge));
  await platform.redis.hSet(Keys.dayChallenge(), { [day]: manifest.challengeId });
  await platform.redis.set(Keys.post(POST_ID), JSON.stringify(post));
  await platform.redis.set(Keys.settings(), JSON.stringify(settings), { nx: true });
  // In-memory fake Reddit only: the post "exists" for getPost, names resolve.
  const postData = postDataFor(manifest);
  platform.reddit.posts = platform.reddit.posts.filter((p) => p.postId !== POST_ID);
  platform.reddit.posts.unshift({
    postId: POST_ID,
    createdAtMs: window.opensAt,
    title: `Beaver Breakaway #1: ${manifest.title}`,
    postData,
    removed: false,
    body: manifest.description,
  });
  for (const name of ['ann', 'bob', 'mod']) platform.reddit.names.set(`t2_${name}`, name);
  for (const bot of BOT_USER_LIST) platform.reddit.names.set(bot.id, bot.name);
  platform.reddit.moderators.add('t2_mod');
  seed = { manifest, postData, map: ctl.map };
  return seed;
};

/** The post the page is on: the seeded daily, or a probe post like the M0 platform check's. */
const PROBE_POST_ID = 't3_probe1';
const currentPost = (s: Seed): { postId: string; postData: unknown } =>
  ctl.post === 'probe' ? { postId: PROBE_POST_ID, postData: { kind: 'probe', probe: 'm0' } } : { postId: POST_ID, postData: s.postData };

// ---------------------------------------------------------------- seeded rankings and archive

const seededPlayers = new Set<string>();

/** Ranked players for today: scores fall in pairs (30, 30, 29, 29, ...) so ranks tie; seed4 has no name. */
const seedPlayers = async (s: Seed, count: number): Promise<void> => {
  const day = s.manifest.dayKey;
  const at = now();
  for (let i = 1; i <= count; i += 1) {
    const userId = `t2_seed${String(i).padStart(2, '0')}`;
    if (seededPlayers.has(`${day}|${userId}`)) continue;
    seededPlayers.add(`${day}|${userId}`);
    const score = Math.max(1, 30 - Math.floor((i - 1) / 2));
    const best: BestRecord = { userId, dayKey: day, score, runId: `seedrun${String(i).padStart(14, '0')}`, acceptedAt: at, bestHaul: Math.min(12, score), bridgesBuilt: 1, excluded: false };
    await platform.redis.set(Keys.best(day, userId), JSON.stringify(best));
    await platform.redis.zAdd(Keys.leaderboard(day), { member: userId, score });
    await platform.redis.hIncrBy(Keys.buckets(day), String(score), 1);
    await platform.redis.zAdd(Keys.userDays(userId), { member: day, score: dayStartMs(day) });
    if (i !== 4) platform.reddit.names.set(userId, `river_${['otter', 'heron', 'pike', 'mink', 'vole', 'newt'][i % 6]}_${i}`);
  }
};

let archiveSeeded = '';

/** Three earlier days in the day index: yesterday (playable, with its own post), a voided day and one on unsupported rules. */
const seedArchive = async (s: Seed): Promise<void> => {
  const today = s.manifest.dayKey;
  if (archiveSeeded === today) return;
  archiveSeeded = today;
  const at = now();
  const rematerialize = (name: string, day: string, id: string): DailyManifest => {
    const { contentHash: _old, ...body } = loadMap(name);
    const window = dayWindow(day);
    return withContentHash({ ...body, challengeId: id, dayKey: day, dailyNumber: Math.max(1, body.dailyNumber - 1), opensAt: isoOf(window.opensAt), closesAt: isoOf(window.closesAt) });
  };
  const [y1, y2, y3] = [1, 2, 3].map((n) => dayKeyOf(dayStartMs(today) - n * DAY_MS)) as [string, string, string];
  const yesterday = rematerialize('m0', y1, `preview-${y1}`);
  const voided = rematerialize('mill-creek', y2, `preview-${y2}`);
  const old = rematerialize('split-rock', y3, `preview-${y3}`);
  const records: [DailyManifest, ChallengeRecord][] = [
    [yesterday, { manifest: yesterday, frozenAt: dayStartMs(y1), voided: null }],
    [voided, { manifest: voided, frozenAt: dayStartMs(y2), voided: { reason: 'A map defect was found after posting', by: 't2_mod', at } }],
    [old, { manifest: { ...old, rulesVersion: 'bb-rules-0' as never }, frozenAt: dayStartMs(y3), voided: null }],
  ];
  for (const [manifest, record] of records) {
    await platform.redis.set(Keys.challenge(manifest.challengeId), JSON.stringify(record));
    await platform.redis.hSet(Keys.dayChallenge(), { [manifest.dayKey]: manifest.challengeId });
  }
  const postId = 't3_preview0';
  const post: PostRecord = { postId, dayKey: y1, challengeId: yesterday.challengeId, contentHash: yesterday.contentHash, rulesVersion: yesterday.rulesVersion, canonical: true, removedAt: null };
  await platform.redis.set(Keys.post(postId), JSON.stringify(post));
  const publication: PublicationRecord = {
    dayKey: y1, challengeId: yesterday.challengeId, contentHash: yesterday.contentHash, state: 'PUBLISHED', attemptId: 'seed', owner: null,
    leaseExpiresAt: null, lastTransitionAt: dayStartMs(y1), postId, duplicates: [], reconcileAttempts: 0, error: null,
  };
  await platform.redis.set(Keys.publish(y1), JSON.stringify(publication));
  // A few ranked players yesterday, so the previous-day link has results.
  for (const [i, score] of [[1, 22], [2, 18], [3, 18]] as const) {
    const userId = `t2_seed${String(i).padStart(2, '0')}`;
    await platform.redis.zAdd(Keys.leaderboard(y1), { member: userId, score });
    await platform.redis.hIncrBy(Keys.buckets(y1), String(score), 1);
  }
};

// ---------------------------------------------------------------- mock API

const apiError = (c: Context, code: ErrorCode, message: string, retryable = false, retryAfterMs?: number): Response => {
  const body: ApiError = { code, message, retryable, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  return c.json(body, ERROR_STATUS[code] as ContentfulStatusCode);
};

const mockState = (s: Seed): CompetitionState => ctl.state ?? competitionState(now(), dayWindow(s.manifest.dayKey), false);

const mockBootstrap = (s: Seed, user: User): BootstrapResponse => {
  const at = now();
  const window = dayWindow(s.manifest.dayKey);
  const state = mockState(s);
  const isModerator = user?.id === 't2_mod';
  return {
    serverNow: isoOf(at),
    nextDayAt: isoOf(dayStartMs(dayKeyOf(at)) + DAY_MS),
    post: { postId: POST_ID, kind: 'daily', canonical: true },
    challenge: ctl.unavailable
      ? null
      : {
          manifest: s.manifest,
          competition: {
            state,
            dayKey: s.manifest.dayKey,
            dailyNumber: s.manifest.dailyNumber,
            opensAt: isoOf(window.opensAt),
            closesAt: isoOf(window.closesAt),
            finalizesAt: isoOf(window.finalizesAt),
            participants: ctl.participants,
            voidReason: state === 'VOID' ? 'a map defect was found after posting' : null,
            lateStart: false,
          },
        },
    unavailable: ctl.unavailable ? { reason: 'MANIFEST_MISSING', message: 'Today’s map could not be loaded from storage.' } : null,
    // With seeded archive days, an unavailable post offers yesterday as practice (as A30 does).
    practiceAlternative:
      ctl.unavailable && archiveSeeded === s.manifest.dayKey
        ? (() => {
            const day = dayKeyOf(dayStartMs(s.manifest.dayKey) - DAY_MS);
            return { challengeId: `preview-${day}`, dayKey: day, title: 'The Shortcut' };
          })()
        : null,
    player: {
      signedIn: user !== null,
      isModerator,
      displayName: user?.name ?? null,
      best: null,
      rank: null,
      streak: null,
      activeRun: null,
    },
    features: { ranked: true, archive: false, share: true, moderator: isModerator },
  };
};

// ---------------------------------------------------------------- pages

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
};

/** Records Devvit effects the page posts to its (absent) parent and follows expanded-mode requests. */
const effectRecorder = (follow: boolean): void => {
  const g = globalThis as unknown as { __fx: unknown[] };
  g.__fx = [];
  addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: string; immersiveMode?: { entryUrl?: string }; loginPrompt?: unknown } | null;
    if (!data || data.type !== 'devvit-internal') return;
    g.__fx.push(data);
    if (data.loginPrompt) console.info('[harness] sign-in prompt requested');
    const url = data.immersiveMode?.entryUrl;
    if (follow && url) setTimeout(() => location.assign(url), 50);
  });
};

/**
 * The route `?autopilot=plan` replays on game.html: the content simulator's
 * best route for the map that builds a bridge (or its best route if none
 * does), as direction and build per input sample. Planned once per map.
 */
const plans = new Map<string, { contentHash: string; frames: [number, 0 | 1][] }>();
const planFor = (manifest: DailyManifest): { contentHash: string; frames: [number, 0 | 1][] } => {
  let plan = plans.get(manifest.contentHash);
  if (!plan) {
    const runs = strategiesFor(manifest).map((strategy) => runAutopilot(manifest, strategy));
    const building = runs.filter((run) => run.summary.bridgesBuilt > 0);
    const best = (building.length > 0 ? building : runs).reduce((a, b) => (b.summary.score > a.summary.score ? b : a));
    plan = { contentHash: manifest.contentHash, frames: best.frames.map((f) => [f.direction, f.build ? 1 : 0]) };
    plans.set(manifest.contentHash, plan);
  }
  return plan;
};

const injectDevvit = (html: string, origin: string, page: string, user: User, s: Seed, follow: boolean, plan = false): string => {
  const post = currentPost(s);
  const devvit = {
    context: {
      postId: post.postId,
      subredditName: SUBREDDIT,
      subredditId: 't5_preview',
      userId: user?.id,
      username: user?.name,
      postData: post.postData,
      appName: 'beaver-breakaway',
      appVersion: 'preview',
    },
    entrypoints: { default: `${origin}/splash.html`, game: `${origin}/game.html` },
    webViewMode: page === 'game.html' ? 2 : 1,
    token: 'preview',
  };
  const json = JSON.stringify(devvit).replace(/</g, '\\u003c');
  const planned = plan ? `globalThis.__bbPlan=${JSON.stringify(planFor(s.manifest))};` : '';
  const script = `<script>globalThis.devvit=${json};globalThis.__bbDebug=true;${planned}(${effectRecorder.toString()})(${follow});(${realtimeShim.toString()})();</script>`;
  return html.replace('<head>', `<head>${script}`);
};

// ---------------------------------------------------------------- live clock

/** The clock offset that puts a round start `lead` ms from now, only ever forward. */
const offsetFor = (lead: number): number => {
  const base = Date.now() + lead;
  let offset = Math.ceil(base / LIVE_RULES.roundCadenceMs) * LIVE_RULES.roundCadenceMs - base;
  // Only ever forward: moving the clock back could land in a round earlier tests already seated.
  while (offset < ctl.offset) offset += LIVE_RULES.roundCadenceMs;
  return offset;
};

/** Someone other than a bot holds a seat in the round starting at `start`. */
const personSeated = async (start: number): Promise<boolean> => {
  for (const room of await readRoundRooms(platform.redis, start)) {
    const match = await readMatch(platform, room.matchId);
    if (match?.slots.some((slot) => !isBotUserId(slot.userId))) return true;
  }
  return false;
};

/**
 * Moves the server clock so the next round starts `lead` ms from now. Bots
 * seated for another round give their seats up first (that lobby is still
 * open) and the next round's crew takes its seats after. With `freePeople`,
 * a person seated in the round just before (still running when the new
 * one's joining closes, so they could not join it) skips the clock one more
 * round, so that round is over.
 */
const shiftClock = async (lead: number, freePeople: boolean): Promise<void> => {
  let offset = offsetFor(lead);
  for (let i = 0; freePeople && i < 3; i += 1) {
    if (!(await personSeated(nextRoundStart(Date.now() + offset) - LIVE_RULES.roundCadenceMs))) break;
    offset += LIVE_RULES.roundCadenceMs;
  }
  await bots.leaveUnless(nextRoundStart(Date.now() + offset));
  ctl.offset = offset;
  platform.clock.set(now());
  await bots.fill();
};

// ---------------------------------------------------------------- server

const app = new Hono();

app.get('/__ctl', async (c) => {
  const q = c.req.query();
  if (q.fail !== undefined) ctl.fail = q.fail === '1';
  if (q.delay !== undefined) ctl.delay = Math.max(0, Math.min(30_000, Number(q.delay) || 0));
  if (q.offset !== undefined) ctl.offset = Number(q.offset) || 0;
  if (q.state !== undefined) ctl.state = ['OPEN', 'GRACE', 'FINAL', 'VOID', 'SCHEDULED'].includes(q.state) ? (q.state as CompetitionState) : null;
  if (q.unavailable !== undefined) ctl.unavailable = q.unavailable === '1';
  if (q.participants !== undefined) ctl.participants = Math.max(0, Number(q.participants) || 0);
  if (q.map !== undefined && /^[a-z0-9-]{1,40}$/.test(q.map)) {
    loadMap(q.map);
    ctl.map = q.map;
    ctl.level = null;
  }
  const seeds: Promise<void>[] = [];
  const userParam = (v: string | undefined): string | null => (v && /^[A-Za-z0-9_-]{1,20}$/.test(v) && v !== 'none' ? v : null);
  if (q.dropSubmitFor !== undefined) ctl.dropSubmitFor = userParam(q.dropSubmitFor);
  if (q.post !== undefined) ctl.post = q.post === 'probe' ? 'probe' : 'daily';
  hub.control(q);
  if (q.liveNext !== undefined) {
    // The next round starts on a minute boundary: put that boundary `liveNext` ms from now.
    await shiftClock(Math.max(LIVE_RULES.joinCloseMs + 500, Math.min(55_000, Number(q.liveNext) || 0)), false);
  }
  if (q.dayIndex === '0') seeds.push(platform.redis.del(Keys.dayChallenge()));
  if (q.dayIndex === '1') {
    seed = null;
    archiveSeeded = '';
  }
  if (q.failSubmitFor !== undefined) ctl.failSubmitFor = userParam(q.failSubmitFor);
  if (q.players !== undefined || q.archive === '1') {
    seeds.push(
      seedToday().then(async (s) => {
        platform.clock.set(now());
        if (q.players !== undefined) await seedPlayers(s, Math.max(0, Math.min(200, Number(q.players) || 0)));
        if (q.archive === '1') await seedArchive(s);
      })
    );
  }
  return Promise.all(seeds).then(() =>
    c.json({
      ...ctl,
      ...hub.status(),
      nextLiveRoundAt: new Date(Math.ceil((now() + LIVE_RULES.joinCloseMs) / LIVE_RULES.roundCadenceMs) * LIVE_RULES.roundCadenceMs).toISOString(),
      mockApi: MOCK_API,
      redditCreateCalls: platform.reddit.createCalls,
      posts: platform.reddit.posts.length,
      seededPlayers: seededPlayers.size,
    })
  );
});

const CORS = { 'Access-Control-Allow-Origin': '*' };
app.get('/__levels', (c) => c.json(levelsReply(), 200, CORS));
app.get('/__level', async (c) => {
  const n = Number(c.req.query('n'));
  if (!Number.isInteger(n) || n < 1 || n > LEVELS.length) return c.json({ error: `n must be 1..${LEVELS.length}`, ...levelsReply() }, 400, CORS);
  await useLevel(n);
  return c.json(levelsReply(), 200, CORS);
});

app.get('/__bots', async (c) => {
  const q = c.req.query();
  const problems: string[] = [];
  const count = q.count === undefined ? undefined : Number(q.count);
  if (count !== undefined && !(Number.isInteger(count) && count >= 0 && count <= MAX_BOTS)) problems.push(`count must be 0..${MAX_BOTS}`);
  if (q.skill !== undefined && !isBotSkillSetting(q.skill)) problems.push('skill must be easy, normal, hard or mixed');
  if (problems.length > 0) return c.json({ error: problems.join('; '), ...bots.status() }, 400, CORS);
  if (count !== undefined || q.skill !== undefined) await bots.configure({ count, skill: q.skill as BotSkillSetting | undefined });
  return c.json(bots.status(), 200, CORS);
});

app.get('/__race', async (c) => {
  const lead = Number(c.req.query('in'));
  const round = (): { nextRoundAt: string; joinClosesAt: string } => {
    const { nextRoundAt, joinClosesAt } = bots.status();
    return { nextRoundAt, joinClosesAt };
  };
  if (!Number.isFinite(lead) || lead < 6_000 || lead > 55_000) return c.json({ error: 'in must be 6000..55000 ms', ...round() }, 400, CORS);
  await seedToday();
  await shiftClock(Math.round(lead), true);
  return c.json({ ...round(), bots: bots.status().bots }, 200, CORS);
});

app.all('/api/*', async (c) => {
  const s = await seedToday();
  if (ctl.delay > 0) await new Promise((resolve) => setTimeout(resolve, ctl.delay));
  if (ctl.fail) return apiError(c, 'STORAGE_UNAVAILABLE', 'The game service is unavailable. Try again.', true, 500);
  platform.clock.set(now());
  const user = userFrom(c.req.header('cookie'));
  // Any cookie user has a Reddit name in the fake, so leaderboards resolve it as Reddit would.
  if (user && !platform.reddit.names.has(user.id)) platform.reddit.names.set(user.id, user.name);
  const path = new URL(c.req.url).pathname;
  if (MOCK_API) {
    if (c.req.method === 'GET' && path === '/api/bootstrap') return c.json(mockBootstrap(s, user));
  }
  const post = currentPost(s);
  const ctx: RequestContext = {
    userId: user?.id,
    username: user?.name,
    postId: post.postId,
    subredditName: SUBREDDIT,
    postData: post.postData,
    loid: loidFrom(c.req.header('cookie')),
  };
  const submitting = c.req.method === 'POST' && path === '/api/runs/submit';
  if (submitting && user && ctl.failSubmitFor === user.name) {
    return apiError(c, 'STORAGE_UNAVAILABLE', 'The game service is unavailable. Try again.', true, 500);
  }
  const response = await contextStore.run(ctx, () => game.fetch(c.req.raw));
  if (submitting && user && ctl.dropSubmitFor === user.name) {
    // Processed by the server, but the answer never reaches the player.
    ctl.dropSubmitFor = null;
    return c.html('<html><body>502 Bad Gateway</body></html>', 502);
  }
  if (response.status === 404 && !response.headers.get('content-type')?.includes('json')) {
    return apiError(c, 'NOT_FOUND', `${c.req.method} ${path} is not implemented on this branch yet`);
  }
  return response;
});

app.get('/__rt', (c) => hub.sse(c));
app.get('/', (c) => c.redirect('/splash.html'));
// showShareSheet checks for the app icon before sharing.
app.on(['GET', 'HEAD'], '/$devvit_icon.png', async (c) => c.body(new Uint8Array(await readFile(new URL('assets/ui/favicon.svg', DIST))), 200, { 'content-type': 'image/svg+xml' }));

app.get('/*', async (c) => {
  const url = new URL(c.req.url);
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^\/+/, '');
  if (rel.startsWith('..') || rel.includes('\0')) return c.notFound();
  let body: Buffer;
  try {
    body = await readFile(new URL(rel, DIST));
  } catch {
    return c.text(`Not found: ${url.pathname} (did you run npm run build?)`, 404);
  }
  const ext = extname(rel);
  const headers: Record<string, string> = { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' };
  if (ext !== '.html') return c.body(new Uint8Array(body), 200, headers);
  const asked = url.searchParams.get('u');
  let cookie = c.req.header('cookie');
  const cookies: string[] = [];
  if (asked !== null && /^[A-Za-z0-9_-]{1,20}$/.test(asked)) {
    cookies.push(`u=${asked}; Path=/; SameSite=Lax`);
    cookie = `u=${asked}`;
  }
  // A loid per browser, kept across visits like Reddit's (D-046); ?loid= sets or (none) removes it.
  const askedLoid = url.searchParams.get('loid');
  if (askedLoid === 'none') cookies.push('loid=; Path=/; SameSite=Lax; Max-Age=0');
  else if (askedLoid !== null && LOID_VALUE.test(askedLoid)) cookies.push(`loid=${askedLoid}; Path=/; SameSite=Lax; Max-Age=31536000`);
  else if (!loidFrom(c.req.header('cookie'))) cookies.push(`loid=preview.${randomBytes(12).toString('base64url')}; Path=/; SameSite=Lax; Max-Age=31536000`);
  const s = await seedToday();
  const plan = rel === 'game.html' && url.searchParams.get('autopilot') === 'plan';
  const html = injectDevvit(body.toString('utf8'), url.origin, rel, userFrom(cookie), s, url.searchParams.get('nav') !== '0', plan);
  const out = new Headers(headers);
  for (const value of cookies) out.append('set-cookie', value);
  return new Response(html, { status: 200, headers: out });
});

// ---------------------------------------------------------------- computer players

/** One request through the routes above (so through the real app), signed in as `cookie`. */
const botRequest = async (cookie: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
  const init: RequestInit = { method, headers: { cookie: `u=${cookie}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: null };
  }
};

const bots = createBots(
  {
    request: botRequest,
    subscribe: (channel, listener) => hub.subscribe(channel, listener),
    now,
    manifest: () => seed?.manifest ?? null,
    log: (line) => console.log(`[bots] ${line}`),
  },
  { count: BOTS_AT_START, skill: BOT_SKILL_AT_START }
);

// The fakes record every realtime message and log line; with bots racing all day, keep only the latest.
setInterval(() => {
  for (const list of [platform.realtime.sent, platform.log.entries] as unknown[][]) if (list.length > 5_000) list.splice(0, list.length - 5_000);
}, 60_000).unref();

await seedToday();
const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[preview] http://localhost:${info.port}/splash.html  (inline card)`);
  console.log(`[preview] http://localhost:${info.port}/game.html    (expanded view)`);
  console.log(`[preview] api: ${MOCK_API ? 'mock bootstrap/start + real app' : 'real app only'}; reddit: in-memory fake (no writes)`);
  console.log(`[preview] seeded ${seed?.manifest.challengeId} for ${seed?.manifest.dayKey} (${seed?.manifest.contentHash.slice(0, 12)})`);
  console.log(`[preview] bots: ${BOTS_AT_START} ${BOT_SKILL_AT_START} (GET /__bots?count=0..${MAX_BOTS}&skill=easy|normal|hard|mixed, /__race?in=<ms>)`);
});

const stop = (): void => {
  bots.stop();
  server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
