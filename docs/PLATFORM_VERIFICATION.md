# M0 platform verification

Record of what the real platform was observed to do. Targets and assumptions are not results; each row says how it was established.

## Environment

| Item | Value |
| --- | --- |
| Date | 2026-12-03 |
| Devvit CLI | `devvit` 0.15.6, logged in as the operator's developer account |
| SDK | `@devvit/web` 0.15.6, `@devvit/start` 0.15.6 |
| Phaser | 4.2.1 |
| Node | 25.8.1 locally (`engines` ≥ 24) |
| Test subreddit | `r/beaver_breakaway_dev` (`devvit.json` `dev.subreddit`, `TEST_SUBREDDIT` in `src/server/spike/probe.ts`) |

## Established from the installed SDK (typings and source, not a live call)

| Behaviour | Finding | Consequence |
| --- | --- | --- |
| Redis transactions | `redis.watch(...keys)` returns a transaction client with `multi`, queued writes, `exec(): any[]`, `discard`, `unwatch`. How `exec` reports a WATCH conflict is **not documented**. | Adapter maps null, empty-for-nonempty-queue or a watch/transaction error to `'conflict'` (D-014). **Must be confirmed live.** |
| Redis commands | `get`, `mGet`, `set` (`nx`, `xx`, `expiration: Date`), `incrBy`, `expire` (relative seconds), `expireTime`, hashes (`hSet`, `hSetNX`, `hIncrBy`, `hGetAll`, …), sorted sets (`zAdd`, `zRange` by rank/score/lex with `limit`, `zScore`, `zRank`, `zRem`, `zRemRangeBy*`). No `EXISTS` or `EXPIREAT`. | Absolute expiry is converted to relative seconds at write time. |
| Custom posts | `reddit.submitCustomPost({ subredditName, title, entry, postData, textFallback })`; post data limited to 2 KB; `Post.getPostData()` reads it back. | Post data stays at the five reference fields; reconciliation can match by challenge ID. |
| Listings | `getNewPosts({ subredditName, limit })` and `getPostsByUser`; posts expose `authorId`, `removed`, `createdAt`. | Reconciliation filters to the app user (`getAppUser`). |
| Moderators | `getModerators({ subredditName, username })`. | `isModerator(userId)` resolves the username, then checks the list, server-side. |
| Trusted context | `context.userId`, `username`, `loid`, `postId`, `postData`, `subredditName`, `appVersion`. | Identity comes only from here. |
| Scheduler | `devvit.json` tasks with optional `cron`; runtime `scheduler.runJob({ name, runAt })` or `{ name, cron }`, `cancelJob`, `listJobs`. | Declared daily/watchdog/cleanup tasks; probe uses runtime jobs for the timing test. |
| Config schema | `dev.subreddit` max 21 chars, pattern `^[a-zA-Z0-9][a-zA-Z0-9_]*$`; triggers include `onAppInstall`, `onAppUpgrade`, `onPostDelete`, `onModAction`. | |

## Live platform results

**Status: blocked on app registration.** `npx devvit playtest` built the app and stopped with:

```
Error: Your app doesn't exist yet - you'll need to run 'npx devvit init' before you can playtest your app.
```

In CLI 0.15.6, `devvit init` registers a new app through the developer website and returns a one-time code (`devvit init <code>`). That needs the operator's browser session; the coordinator did not perform it.

When the app is registered and `npm run dev` (playtest) runs, the install trigger runs the probe automatically in `r/beaver_breakaway_dev` and logs every result with the prefix `[bb-probe]`. The probe creates one test post, records Redis and transaction behaviour, and schedules a one-off job (+60 s) and a runtime cron aimed at a specific UTC minute (+3 min). The moderator menu item **Beaver Breakaway: Platform check** re-runs it and shows the report.

| # | Smoke test (ACCEPTANCE "Real platform smoke tests") | How it is checked | Result |
| --- | --- | --- | --- |
| 1 | App upload and a real playable custom post | probe `reddit.submitCustomPost`, post opens | pending |
| 2 | Inline launch and expanded view on desktop and a mobile client | operator opens the probe post (inline card → "Open the expanded view") | pending |
| 3 | Authenticated and logged-out bootstrap | `/api/spike/whoami` shown on both views, signed in and in a logged-out browser | pending |
| 4 | Redis reads, writes, transactions (commit and conflict), TTLs, sorted sets | probe `redis.*` checks | pending |
| 5 | Accelerated schedule, then production schedule | probe one-off and UTC-minute cron firings; declared `watchdog` every 5 min | pending |
| 6 | Moderator authorization, permitted and non-permitted user | menu item as moderator; `whoami.isModerator` for a non-moderator | pending |
| 7 | Full start, finish, verify, rank, share, retry flow | after M2 | pending |
| 8 | Daily rollover through the actual services | after M3 | pending |

## Live checks raised during implementation

These behaviours are covered by fakes in tests but must be confirmed against real Reddit before launch:

| Raised by | Check | Why it matters |
| --- | --- | --- |
| A30 / D-014 | What `exec()` returns or throws on a WATCH conflict (the probe's `redis.tx.conflict` row) | The adapter must report `conflict`, never a false commit |
| A30 / D-020 | `context.postData` reaches every `/api/*` request from both the inline and expanded entry points | Bootstrap compares it with the stored reference; if missing, every post would show as not canonical |
| A50 | The real `onPostDelete` and `onModAction` payloads, and the `removelink`/`spamlink` action names | Removal handling must stop automatic recreation (P09) |
| A50 | `scheduler.runJob` on a declared task without `cron` (`publication-reconcile`) | Follow-up reconciliation; the 5-minute watchdog covers it if not |
| A50 / POSTING | The `0 0 * * *` cron fires at 00:00 **UTC** (the probe's UTC-minute cron settles this) | Day boundaries are UTC by contract |
| A21 / D-031 | Ranked timing inside the Reddit webview on a phone: countdown alignment, background-tab behaviour, frame rate | G13/G14 are proven in desktop Chrome only |
| A60 | `showShareSheet` availability in each client; `navigateTo` to the canonical post | Sharing falls back to copy text when unavailable |

