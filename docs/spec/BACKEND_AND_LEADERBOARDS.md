# Beaver Breakaway backend and leaderboard specification

## Authority and platform boundaries

Use Devvit Web server endpoints and Devvit Redis. Derive installation, subreddit, user, and post identity from server context. Never trust a submitted `userId`, username, final score, role, challenge date, or privileged flag.

The platform supports Redis sorted sets and transactions. Keep transactions short and release watched keys on every early exit. The documented request ceiling is 30 seconds, so a 60-second game must be verified by fast simulation, not by waiting in a server request. [Redis](https://developers.reddit.com/docs/capabilities/server/redis), [platform limits](https://developers.reddit.com/docs/guides/faq)

Use adapters for platform calls and an injected server clock in tests. Do not expose clock manipulation in production routes. Do not store installation state in module-level memory.

## Shared API contracts

```typescript
type InputFrame = {
  sample: number;
  direction: number;
  build: boolean;
};

type RunStartResponse = {
  runId: string;
  challengeId: string;
  contentHash: string;
  rulesVersion: string;
  serverNow: string;
  startAt: string;
  finishAt: string;
  submitBy: string;
  inputSamples: 600;
};

type RunSubmission = {
  runId: string;
  contentHash: string;
  rulesVersion: string;
  frames: InputFrame[];
};

type VerifiedReceipt = {
  runId: string;
  challengeId: string;
  score: number;
  bestHaul: number;
  bridgesBuilt: number;
  spentLogs: number;
  finalStateHash: string;
  inputHash: string;
  acceptedAt: string;
  personalBest: number;
  improved: boolean;
};
```

Runtime validators enforce exact ranges, array lengths, supported versions, payload size, and unknown-field handling. TypeScript types alone are insufficient.

Use a consistent JSON error shape with `code`, `message`, `retryable`, and optional `retryAfterMs`. Important codes include `AUTH_REQUIRED`, `DAILY_CLOSED`, `CHALLENGE_UNAVAILABLE`, `RUN_ACTIVE`, `RUN_EXPIRED`, `RUN_TOO_EARLY`, `RUN_OWNER_MISMATCH`, `INPUT_INVALID`, `VERSION_MISMATCH`, `SUBMISSION_CONFLICT`, `VERIFICATION_BUSY`, `RATE_LIMITED`, `STORAGE_UNAVAILABLE`, and `MOD_REQUIRED`.

## Endpoint inventory

| Endpoint | Purpose and restrictions |
| --- | --- |
| `GET /api/bootstrap` | Resolve current post, immutable manifest, server time, competition status, player best, and available features |
| `POST /api/runs/start` | Authenticated ranked session bound to the canonical post and exact manifest |
| `POST /api/runs/abandon` | Abandon only the caller's active session |
| `POST /api/runs/submit` | Verify and record the caller's session; never accepts a final score |
| `GET /api/runs/:runId` | Caller-only receipt or processing status; supports uncertain-response recovery |
| `GET /api/leaderboard` | Bounded pagination, shared ranks, participant count, and caller's own best |
| `GET /api/archive` | Bounded available challenge summaries and immutable archive references |
| `POST /api/profile/delete` | Authenticated deletion of stored player data with clear confirmation UI |
| `GET /api/mod/status` | Moderator-only queue, publication jobs, storage health, and recent failures |
| `POST /api/mod/challenges/import` | Bounded draft import and validation report |
| `POST /api/mod/challenges/approve` | Approve the exact validated content hash |
| `POST /api/mod/daily/ensure` | Run the safe publisher for an authorized date |
| `POST /api/mod/daily/reconcile` | Reconcile a specific uncertain publication |
| `POST /api/mod/daily/void` | Void a defective competition with an audit reason |
| `POST /api/mod/leaderboard/exclude` | Exclude a player from one day's rankings with a reason |
| `POST /api/mod/settings` | Change future publishing settings; cannot rewrite frozen days |

Derive the day for player endpoints from the current trusted post. Moderator date parameters require separate authorization and bounds. Routes must not permit posting into a caller-supplied unrelated subreddit.

## Ranked session lifecycle

States are `ISSUED`, `VERIFYING`, `ACCEPTED`, `REJECTED`, `ABANDONED`, and `EXPIRED`.

1. Load assets and obtain bootstrap before requesting a session.
2. On an explicit ranked-play action, authenticate the caller and confirm the post is canonical and the challenge is open.
3. Atomically ensure the user has no other active ranked session in this installation. Return the existing session status rather than issuing two.
4. Create a cryptographically random run ID and store its user, post, day, manifest hash, rules version, server timestamps, and lifecycle status.
5. Assign `startAt = serverNow + 3 seconds`, `finishAt = startAt + 60 seconds`, and `submitBy = finishAt + 15 seconds`. Reject ranked start if assigned `startAt` is not before the day's close.
6. The client aligns its countdown to the server response and a monotonic clock. If the response arrives too late to begin at its assigned time, abandon and retry rather than silently moving the start time.
7. Record exactly 600 quantized control samples. The game renderer cannot alter the simulation tick count.
8. Retry submission with the same run ID and exact input body after a lost response. Query receipt status before creating another run.

For legitimate replay, store only necessary session metadata. The client holds the input transcript until submission. Set explicit expiry on every temporary record; abandoned and unused sessions cannot accumulate forever.

Suggested abuse controls are one active ranked run per user, at most 12 start requests per rolling ten minutes, and at most six submission requests per minute. These are defensive request limits, not a daily attempt cap. Tune them after observing actual behavior.

## Replay verification and submission recovery

Perform bounded payload validation before expensive work: initial limit 48 KB, exactly 600 frames, ordered sample numbers 0 through 599, direction 0 through 256, and boolean build values.

The submission algorithm is:

1. Resolve session and trusted user; reject a missing, foreign, unsupported, or abandoned session.
2. Compute a canonical input hash. If already accepted with that hash, return the stored receipt. A different hash for the same started submission is a conflict.
3. Require first receipt between `finishAt` and `submitBy`. A premature valid submission returns `RUN_TOO_EARLY` with the remaining delay rather than advancing the game clock.
4. Atomically claim verification with a short owner lease, preserving `firstReceivedAt` and the input hash. Duplicate requests may poll while verification is in progress.
5. Run all 1,800 ticks using the stored manifest and supported rules module. Derive score and metrics from the engine.
6. Check invariants and conservative bounds, including score no greater than total available logs.
7. Atomically accept the run, improve the personal best when appropriate, update rank indexes and progress, store the receipt, and clear the active-run pointer only if it still references this run.
8. On retry after a verification interruption, require the same input hash. Recovery may finish within the bounded processing window even after `submitBy` when first receipt was timely.

Target replay verification below 200 milliseconds on measured representative fixtures. This is an engineering target to benchmark, not an established platform result. Keep a hard processing deadline of at most 30 seconds after timely first receipt and before the daily finalization boundary. Do not allow an indefinite verifying state.

Concurrent duplicate requests must not double-count completions or revert a higher personal best. Use optimistic concurrency around session, per-user best, and profile keys, with bounded retries and clear busy errors.

Legal replay verification catches forged scores, movement through water, duplicate pickups, impossible bridge spending, clock stretching, and version mismatches. It cannot reliably distinguish an automated solver from a person producing legal inputs. Do not market it as bot-proof.

## Leaderboard and ties

The primary score is banked logs, descending. All attempts use the same day's manifest. Store only each player's best accepted score in the ranking set; never sum retries.

Display competition ranks such as 1, 1, 3. Do not expose Redis's member ordering as a hidden tie-break. Use a small integer score histogram to calculate `1 + number of players with a strictly higher score`.

For a new player result, increment that score's histogram bucket. For an improvement, decrement the previous bucket and increment the new one. Execute these increments, the best record, ranking-set write, and session receipt in the same successful transaction. Do not watch the entire shared leaderboard for ordinary submissions; per-player optimistic checks plus atomic bucket increments avoid unnecessary cross-player contention.

Return at most 25 ranking rows per page and resolve display names at read time. Cache rank responses briefly, label stale/offline data, and fetch again after accepted improvement. Daily leaderboards are installation-wide, not global across Reddit.

Moderators can exclude a user for one day with a recorded reason. Remove that best score and update the histogram consistently, retain a private moderation record, and reject further ranked submissions for that excluded player/day. Do not publicly label the person a cheater. A restore action reinstates the retained valid best if authorized.

## Progress and streaks

A completed, accepted ranked run counts as daily participation, including a valid zero-score run. Practice and rejected submissions do not count.

For each user, store a bounded recent map of participated UTC days and derive current and longest streaks from it. Derivation avoids late old-day completions corrupting a newer day's streak. An accepted replay of the same day cannot add another streak day.

Streaks and cosmetics must not modify speed, capacity, bridge costs, or ranked rewards. Community village progress is P2; if added, use each player's daily best or its positive improvement delta rather than farming repeated runs.

## Redis record layout

All keys are already isolated by the platform installation. Prefix them with `bb:v1:` for application schema versioning, not a fabricated global tenant layer.

| Key suffix | Value | Retention target |
| --- | --- | --- |
| `settings` | Publishing enabled, launch date, supported configuration | Installation lifetime |
| `queue` | Date-to-approved-content index | Rolling upcoming queue |
| `challenge:{challengeId}` | Frozen manifest and lifecycle metadata | 180 days after close |
| `post:{postId}` | Challenge reference and canonical status | Same as corresponding manifest |
| `publish:{dayKey}` | Publication state, owner, attempt, post ID, errors | 180 days |
| `run:{runId}` | Session, digest, lifecycle, compact receipt | At most 24 hours after finish |
| `active:{userId}` | Active run pointer | Until finish plus bounded submission/recovery time |
| `best:{dayKey}:{userId}` | Best score, receipt summary, moderation flags | 30 days after close |
| `lb:{dayKey}` | Sorted set of user ID to best score | 30 days after close |
| `buckets:{dayKey}` | Hash of integer score to participant count | Same as ranking set |
| `profile:{userId}` | Recent participation days, streaks, preferences | 180 days from activity |
| `userDays:{userId}` | Bounded index for user data removal | At most 180 days |
| `replay:{dayKey}:{userId}` | Optional diagnostic replay for a bounded top sample | Seven days, at most 20 per day |
| `audit:{recordId}` | Bounded moderator action metadata | 90 days |
| `health` | Last successful jobs and categorized failures | Small rolling record |

Use absolute expiry timestamps where a challenge date governs retention. Updating a score must not keep an old leaderboard alive indefinitely. Keep explicit date indexes for cleanup rather than relying on listing every Redis key.

Do not store raw transcripts for every retry. Store compact receipts for idempotency and only a bounded diagnostic sample of verified replays. Account for the lower unpublished-app storage allowance when building the hackathon version.

## Privacy and failure handling

- Persist Reddit user IDs only where needed for rankings, progress, and moderation. Avoid storing duplicate profile information.
- Do not log tokens, raw identities, complete replays, or request bodies in ordinary logs.
- Explain retention and user deletion in a privacy page and in-app help.
- Deletion removes profile, indexed personal bests, ranking membership, score buckets, active sessions, and retained replay samples. Keep only necessary minimal abuse records under a documented policy, not an undeclared permanent archive.
- Score persistence failure must never display a verified success. Keep the local result visible and allow safe retry.
- A profile deletion or moderator exclusion may require bounded cleanup batches; mark progress and finish idempotently.
- Public leaderboards must handle missing or deleted accounts with a neutral unavailable-name display, not leaked IDs.
