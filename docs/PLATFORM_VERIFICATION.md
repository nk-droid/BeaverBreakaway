# M0 platform verification

## Centred joystick / smooth cadence release — 2026-12-08

Uploaded and installed **v0.0.11** in **r/beaver_breakaway_dev**, replacing v0.0.10. Source `7753667` on GitHub `main`. The mobile joystick is centred at the bottom, a double-tap requests one build, Pad retains its Build button, and desktop remains keyboard-only. Automatic cadence attempts 60 FPS with a 30 FPS fallback; explicit Performance mode stays at 30. Full release check passed (923 unit/integration tests, 26 property tests, content/bundle validation, typecheck, lint and build), with 33 distinct focused browser checks across the documented runs. A legal mobile route verified spending exactly three logs and opening a bridge through the gesture. Raw [performance evidence](performance/2026-12-08-centred-stick.json) records about 59.9 FPS in both layouts under desktop 6× CPU throttling. Physical Android/WebView validation remains pending; reopen the post and leave explicit Performance mode off when testing automatic cadence.


## Lean mobile / lobby recovery release — 2026-12-08

Uploaded and installed **v0.0.10** in **r/beaver_breakaway_dev**, replacing v0.0.9. Source: `65abd7f` on GitHub `main`. The Devvit install command reported success. Full release check passed: 918 unit/integration tests, 26 property tests, content validation, generated-bundle checks, typecheck, lint and build. 27 distinct focused browser checks passed, including a snapshot transport ignoring abort and an indefinitely stalled engine download. Local eight-player, 96-log Canvas2D tests under 6× CPU throttling measured 30.00 / 29.94 FPS in portrait / landscape; [raw evidence](performance/2026-12-08-lean-render.json) includes long-task limits. Actual smoothness and lobby recovery on the reported Android phones remain pending operator retest of this new version.


## Mobile performance release — 2026-12-08

Uploaded **v0.0.9** from source commit `e1e093f` and upgraded **r/beaver_breakaway_dev** from v0.0.8 using the Devvit CLI. The install command reported success. GitHub `main` contains the tested source and regression tests. Full release check passed (916 unit/integration tests, 26 property tests, content validation, bundle drift checks, typecheck, lint and build); 31 focused browser checks passed across the documented runs. See [performance evidence](PERFORMANCE.md) for the earlier polling timeout and successful repeat checks. Physical-phone smoothness after this deployment remains unverified.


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

**Playtest run by the operator on 2026-12-03** with `npx devvit playtest` in `r/beaver_breakaway_dev` (app `beaver-breakaway`, versions 0.0.1 to 0.0.1.4). Results are from `devvit logs beaver_breakaway_dev`, probe lines `[bb-probe]`, all 12/12 checks passing.

| # | Smoke test | Observed result |
| --- | --- | --- |
| 1 | App upload and a real custom post | **Pass.** `submitCustomPost` created `t3_1yc1bnj` in 763 ms; `getPostById` + `getPostData()` returned the exact post data. |
| 2 | Inline launch and expanded view on desktop | **Pass (desktop web).** The operator opened the probe post inline and expanded (screenshots, 2026-12-04 IST). Mobile client: **pending**. |
| 3 | Authenticated bootstrap | **Pass.** The trusted context gave the user ID, username and subreddit; bootstrap answered and correctly refused the probe post as "no daily challenge". Logged-out: **pending**. |
| 4 | Redis | **Pass.** `set` NX on an existing key replies `""` (adapter maps it to false); `mGet` gives `null` for missing; `incrBy 0` gives `0`; `hIncrBy` and sorted sets behave as Redis, including `zScore` 0 and `by: 'score'` ranges. Transaction commit replies `[5, 1]`. **Transaction conflict:** `exec()` **throws** `2 UNKNOWN: redis: transaction failed` and nothing is applied. D-014 is now confirmed, and the adapter matches exactly this message (`isConflictError`). `expireTime` returns **remaining seconds** (3599), not an absolute time; the app never relies on it. |
| 5 | Scheduler | **Pass.** One-off `runJob` fired within 60 ms of `runAt`. A runtime cron `25 18 * * *` fired at **18:25:34 UTC**, so cron is interpreted in **UTC**. The declared `*/5` watchdog fires every 5 minutes. (Two cron probes fired because two installs each scheduled one; the probe now cancels the previous one.) |
| 6 | Moderator authorization | **Pass (permitted user).** `getModerators` listed 3 moderators and `isModerator(installer)` was true. Non-moderator: **pending**. |
| 7 | Full start, finish, verify, rank, share, retry flow | **Pending**: needs a daily post (see below). |
| 8 | Daily rollover through the actual services | **Pending**. |

**Finding:** `getNewPosts` filtered to the app author did **not** list the post created a moment earlier (`listedByAppAuthor: false`). Reconciliation therefore cannot rely on immediate listing visibility. It already treats "not listed" as uncertain (P08) and never recreates the post blindly. Moderators can adopt a post by ID, which uses `getPostById`.

**Finding:** the playtest CLI rewrites `devvit.json` and `package.json` when it starts, from the copy it read. An edit landing in that window was lost, and the moderator tools menu item was restored by hand.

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
| D-046 | A logged-out viewer's request context carries `context.loid` (typed `@experimental`, read from the signed request context), stable across a session and its reloads | Guests race live only with a loid; without one they get the sign-in prompt and practice, as before |

