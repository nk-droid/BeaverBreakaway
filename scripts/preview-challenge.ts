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
 *   state=OPEN|GRACE|FINAL|VOID|SCHEDULED|auto   (mock mode) competition state
 *   unavailable=1|0                              (mock mode) bootstrap without a challenge
 *   participants=<n>                             (mock mode) participant count
 * Reply: the current controls plus recorded fake-Reddit calls.
 *
 * Splash buttons emit Devvit effects; the page records them in
 * `globalThis.__fx` and follows expanded-mode requests to the game page
 * (add `?nav=0` to stay on the card). Pages also get `__bbDebug = true`,
 * which enables harness-only switches on game.html: `?autopilot=1` plays
 * the m0 route by itself, `?fps=30|60|120` fixes Phaser's frame rate, and
 * the finished transcript is left in `globalThis.__bbLastRun`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, normalize } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createApp } from '../src/server/app.ts';
import { createTestPlatform } from '../src/server/platform/fakes.ts';
import { ERROR_STATUS, type ApiError, type BootstrapResponse, type ErrorCode } from '../src/shared/contracts/api.ts';
import { parseManifest, postDataFor, withContentHash, type DailyManifest, type DailyPostData } from '../src/shared/contracts/manifest.ts';
import type { Deps, RequestContext } from '../src/shared/contracts/platform.ts';
import { Keys, type ChallengeRecord, type PostRecord, type Settings } from '../src/shared/contracts/storage.ts';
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
};
const now = (): number => Date.now() + ctl.offset;

// ---------------------------------------------------------------- platform

const platform = createTestPlatform(now());
const contextStore = new AsyncLocalStorage<RequestContext>();
const anonymous: RequestContext = {
  userId: undefined,
  username: undefined,
  postId: POST_ID,
  subredditName: SUBREDDIT,
  postData: undefined,
};
const deps: Deps = { ...platform, context: () => contextStore.getStore() ?? anonymous };
const game = createApp(deps);

type User = { id: string; name: string } | null;
const userFrom = (cookie: string | undefined): User => {
  const value = /(?:^|;\s*)u=([^;]*)/.exec(cookie ?? '')?.[1] ?? 'ann';
  if (value === 'none') return null;
  const name = /^[A-Za-z0-9_-]{1,20}$/.test(value) ? value : 'ann';
  return { id: `t2_${name}`, name };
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

/** The chosen map as today's open challenge, written exactly as the server stores one. */
const seedToday = async (): Promise<Seed> => {
  const day = dayKeyOf(now());
  if (seed?.manifest.dayKey === day && seed.map === ctl.map) return seed;
  const window = dayWindow(day);
  const { contentHash: _old, ...body } = loadMap(ctl.map);
  const manifest = withContentHash({ ...body, dayKey: day, opensAt: isoOf(window.opensAt), closesAt: isoOf(window.closesAt) });
  const parsed = parseManifest(JSON.parse(JSON.stringify(manifest)) as unknown);
  if (!parsed.ok) throw new Error(`Seed manifest invalid: ${JSON.stringify(parsed.errors)}`);
  const at = now();
  const challenge: ChallengeRecord = { manifest, frozenAt: at, voided: null };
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
  platform.reddit.moderators.add('t2_mod');
  seed = { manifest, postData, map: ctl.map };
  return seed;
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
    practiceAlternative: null,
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

const injectDevvit = (html: string, origin: string, page: string, user: User, s: Seed, follow: boolean): string => {
  const devvit = {
    context: {
      postId: POST_ID,
      subredditName: SUBREDDIT,
      subredditId: 't5_preview',
      userId: user?.id,
      username: user?.name,
      postData: s.postData,
      appName: 'beaver-breakaway',
      appVersion: 'preview',
    },
    entrypoints: { default: `${origin}/splash.html`, game: `${origin}/game.html` },
    webViewMode: page === 'game.html' ? 2 : 1,
    token: 'preview',
  };
  const json = JSON.stringify(devvit).replace(/</g, '\\u003c');
  const script = `<script>globalThis.devvit=${json};globalThis.__bbDebug=true;(${effectRecorder.toString()})(${follow});</script>`;
  return html.replace('<head>', `<head>${script}`);
};

// ---------------------------------------------------------------- server

const app = new Hono();

app.get('/__ctl', (c) => {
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
  }
  return c.json({ ...ctl, mockApi: MOCK_API, redditCreateCalls: platform.reddit.createCalls, posts: platform.reddit.posts.length });
});

app.all('/api/*', async (c) => {
  const s = await seedToday();
  if (ctl.delay > 0) await new Promise((resolve) => setTimeout(resolve, ctl.delay));
  if (ctl.fail) return apiError(c, 'STORAGE_UNAVAILABLE', 'The game service is unavailable. Try again.', true, 500);
  platform.clock.set(now());
  const user = userFrom(c.req.header('cookie'));
  const path = new URL(c.req.url).pathname;
  if (MOCK_API) {
    if (c.req.method === 'GET' && path === '/api/bootstrap') return c.json(mockBootstrap(s, user));
  }
  const ctx: RequestContext = {
    userId: user?.id,
    username: user?.name,
    postId: POST_ID,
    subredditName: SUBREDDIT,
    postData: s.postData,
  };
  const response = await contextStore.run(ctx, () => game.fetch(c.req.raw));
  if (response.status === 404 && !response.headers.get('content-type')?.includes('json')) {
    return apiError(c, 'NOT_FOUND', `${c.req.method} ${path} is not implemented on this branch yet`);
  }
  return response;
});

app.get('/', (c) => c.redirect('/splash.html'));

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
  if (asked !== null && /^[A-Za-z0-9_-]{1,20}$/.test(asked)) {
    headers['set-cookie'] = `u=${asked}; Path=/; SameSite=Lax`;
    cookie = `u=${asked}`;
  }
  const s = await seedToday();
  const html = injectDevvit(body.toString('utf8'), url.origin, rel, userFrom(cookie), s, url.searchParams.get('nav') !== '0');
  return c.body(html, 200, headers);
});

await seedToday();
const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[preview] http://localhost:${info.port}/splash.html  (inline card)`);
  console.log(`[preview] http://localhost:${info.port}/game.html    (expanded view)`);
  console.log(`[preview] api: ${MOCK_API ? 'mock bootstrap/start + real app' : 'real app only'}; reddit: in-memory fake (no writes)`);
  console.log(`[preview] seeded ${seed?.manifest.challengeId} for ${seed?.manifest.dayKey} (${seed?.manifest.contentHash.slice(0, 12)})`);
});

const stop = (): void => {
  server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
