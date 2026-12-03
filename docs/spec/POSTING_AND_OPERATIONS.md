# Beaver Breakaway posting and operations specification

## Publishing model

Create one playable Reddit custom post per UTC day per installation. Post as the app account. Do not use PRAW, a personal access token, an external scheduler, or a user impersonation flow.

Use `reddit.submitCustomPost()` with the configured inline entry point and compact challenge reference. Devvit exposes distinct post entry points and post data for this purpose. [Custom post documentation](https://developers.reddit.com/docs/capabilities/creating_custom_post)

The post title should be generated from approved content, for example `Beaver Breakaway — Daily #024: Fork in the River`. The preview shows the actual day's map, a one-line strategic twist, and a clear play action. The full game opens from a user gesture, not automatically during feed scrolling.

Text fallback should identify the game and explain how to open it on a supported Reddit client. A post-preview image is optional for the first slice; if used, follow Reddit's media hosting requirements rather than inserting an arbitrary external image URL.

## Scheduling

Use configuration-managed tasks in `devvit.json`:

| Task | Proposed cron | Responsibility |
| --- | --- | --- |
| Daily publication | `0 0 * * *` | Ensure today's approved challenge has one canonical post |
| Watchdog | `*/5 * * * *` | Reconcile state, detect missing posts or queue gaps, finalize eligible days |
| Cleanup | `17 2 * * *` | Process a bounded batch of expired application records and diagnostic replays |

The product's day boundary is UTC. Confirm the SDK scheduling interpretation during M0 with a real test job and recorded UTC timestamps before enabling public posting. Do not assume a developer machine's timezone controls the job.

Declared jobs are rescheduled on installation and upgrade; do not also create equivalent runtime cron jobs and accidentally run both. Keep all handlers safe to repeat. [Scheduler documentation](https://developers.reddit.com/docs/capabilities/server/scheduler)

Both the daily task and moderator create-today action call the same `ensureDailyPublished` service. The watchdog can discover a missed day without waiting another 24 hours.

## Publication records and states

Use `READY`, `CLAIMED`, `POSTING`, `PUBLISHED`, `RECONCILE_REQUIRED`, `REMOVED`, and `FAILED` states.

A record contains day key, immutable manifest ID and hash, current state, attempt ID, owner token, lease expiry, last transition time, canonical post ID if known, and a bounded error summary.

The normal flow is:

```mermaid
flowchart TD
  Trigger["Daily job or moderator request"] --> Guard["Check settings and approved content"]
  Guard --> Existing{"Canonical post already recorded"}
  Existing -->|Yes| Return["Return existing post"]
  Existing -->|No| Claim["Claim the day's publication record"]
  Claim --> Freeze["Freeze exact approved manifest"]
  Freeze --> Create["Create Reddit custom post"]
  Create -->|Post ID returned| Save["Record canonical post and index"]
  Save --> Published["Mark published"]
  Create -->|Outcome uncertain| Reconcile["Stop blind retries and reconcile"]
```

## Safe publication algorithm

1. Read settings. If automatic posting is disabled or no approved content exists, do not publish.
2. Derive the UTC day on the server. Verify the caller is a scheduled task or authorized moderator.
3. If a canonical post is already recorded, return it without another Reddit write.
4. Claim the day's record through an optimistic transaction with a fresh owner token and lease. A second request must observe and respect this owner.
5. Freeze the approved manifest and persist the publication intent before the external write.
6. Re-check ownership immediately before calling Reddit; an expired stale owner cannot publish.
7. Create the custom post with the day and challenge identifiers in post data.
8. On a confirmed returned post ID, transactionally set it as canonical and create its post index. If ownership changed, reconcile the returned ID rather than discarding it and recreating.
9. Only after the canonical association is durable may ranked starts use the post.
10. Mark known pre-publication validation failures as failed or retryable. Mark any uncertain outcome after the create call starts as `RECONCILE_REQUIRED`.

Redis and Reddit post creation are not one atomic transaction. The goal is duplicate-resistant publication with recovery, not an unsupported exactly-once guarantee.

## Recovery after uncertainty

On timeout, process crash, or a successful create followed by a failed Redis write:

- Do not immediately call create again.
- Search a bounded set of recent posts in this installation's subreddit, restricted to the app author where supported, and inspect matching challenge identifiers.
- If exactly one matching post exists, adopt it and complete the canonical mapping.
- If multiple match, retain a deterministic canonical choice, flag a duplicate incident, and direct players to the canonical post. Do not automatically delete or remove content.
- If no match is yet visible, retry read-only reconciliation after a short delay. Absence in a bounded listing is not proof that creation failed.
- After bounded reconciliation attempts, require moderator resolution. Expose adopt-existing and explicit retry-create actions with the possible-duplicate consequence explained.

Store attempt and owner metadata so an old job cannot overwrite a newer resolved state. A lease expiry does not by itself authorize repeating an uncertain external write.

If a canonical post is deleted or removed, mark it unavailable and stop automatic recreation. Respect moderation. A moderator may explicitly authorize a replacement with the same frozen challenge, a new canonical post ID, and a visible recovery record.

## Initialization and settings

On first installation, initialize schema and default settings idempotently. Automatic public posting starts disabled until a moderator previews a challenge, selects or confirms launch settings, and explicitly enables it.

On upgrade, migrate only known schema versions, preserve publication records, and do not reset launch date, scores, or jobs. Refuse ranked starts referencing an unsupported rules version instead of swapping in current rules.

Register lifecycle and deletion handlers only where needed. Deletion handlers receive identifiers, not necessarily deleted content, and must tolerate repeated events. [Trigger event catalog](https://developers.reddit.com/docs/capabilities/server/trigger-events)

The moderator UI should include:

- Current day, canonical post, competition status, and any uncertain publication.
- Seven-day queue with exact approval hashes, preview, validation report, and replace-unpublished controls.
- Enable or pause future posting, create today's missing post, reconcile a specific attempt, and adopt an existing matching post.
- Void competition, exclude or restore a daily ranking entry, and reason-based audit history.
- Last job successes, queue-depth warning, storage failures, and cleanup backlog.

Every privileged server handler independently verifies moderator authority. Hiding a button is not authorization. Do not accept a role or `isModerator` value from the client.

## Social features

The first release supports a native share sheet and copyable result summary with a link to the canonical daily post. Result values come from a verified receipt; a practice result is labeled practice.

Do not post a comment on every completed round. An optional P2 comment feature needs an explicit user action, correct user-action permissions, duplicate prevention, and its own external-write recovery. If those requirements are not complete, keep share-sheet and copy behavior instead.

Do not auto-subscribe users, send daily DMs, claim a game is multiplayer, or create manufactured discussion comments. Streaks must not require sharing or joining a team.

## Observability and operator responses

Record structured events with day, challenge hash, run or publication ID, action, status, duration, and categorized error. Exclude tokens and unnecessary personal data.

| Signal | Response |
| --- | --- |
| No published post shortly after boundary | Watchdog attempts safe ensure or reconciliation; moderator warning if unresolved |
| Fewer than three approved future days | Queue warning; prepare more content before exhaustion |
| Replay verification becomes slow | Inspect entity counts and engine changes; cap work rather than extending requests indefinitely |
| Score transactions conflict frequently | Inspect per-user retry patterns and transaction scope; do not watch shared ranking keys unnecessarily |
| Storage writes fail | Preserve read-only and practice behavior; disable false-success UI and process safe cleanup |
| Rules or manifest defect | Stop ranked starts, record void reason, preserve audit and existing receipts, prepare a future fixed version |
| Post removed | Stop automatic reposting and defer to authorized moderator recovery |

The operator view is sufficient for MVP alerting. External notifications can be added later with explicit configuration.

## Deployment and release

1. Create a standalone game repository and use the official current Phaser starter. Do not scaffold the game inside the blog repository.
2. Pin the actual stable dependency versions and confirm build outputs against the current Devvit schema.
3. Register the app and authenticate through the intended Reddit developer account. Keep credentials out of source and agent handoff files.
4. Use a development subreddit where the user has appropriate moderator access. Keep publishing disabled by default.
5. Exercise manual post creation, full gameplay, ranked submission, and a short test schedule on real Reddit. Local mocks are not proof that posting and permissions work.
6. Run the accepted queue and rollover tests, then upload a candidate build.
7. For the current hackathon, provide the actual app listing and public demo post; do not submit broad publishing review merely to make a submission link. Follow the event's upload/playtest instruction. [Official submission requirements](https://redditgameofday2026.devpost.com/)
8. After the event or for normal distribution, follow Reddit's launch and review process. Do not promise review completion dates.

Automated tests must default to mocked Reddit writes. A test that creates a real post must require an explicit test-subreddit configuration, never default to a production community.

## Rollback

Maintain the previous working uploaded build and the rules registry needed for existing days. Deploy cosmetic and non-gameplay fixes without altering frozen manifests. Roll out scoring changes only with a new rules version and new daily content.

When a severe defect affects fairness, void the competition visibly rather than quietly resetting selected players. A rollback must not delete publication intent or regenerate a day under different rules.
