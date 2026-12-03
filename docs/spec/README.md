# Beaver Breakaway implementation plan

Date: 2026-12-03

Build Beaver Breakaway as a Reddit-native, single-player, 60-second arcade game. Players collect a train of logs, bank them at a lodge, or spend some logs to open bridges. Each daily challenge should make a different collection route worth trying. Every player in a subreddit receives the same challenge and competes asynchronously on a verified daily leaderboard.

The first delivery is a playable vertical slice on Reddit, not a standalone website or a polished concept trailer. This package specifies the complete launch implementation and provides dependency-ordered work orders for coding agents.

## Reading order

1. [Gameplay specification](GAMEPLAY.md): authoritative rules, simulation, controls, visuals, and screens.
2. [Daily challenge specification](DAILY_CHALLENGES.md): immutable challenge manifests, authorship, variety, validation, and midnight behavior.
3. [Backend and leaderboard specification](BACKEND_AND_LEADERBOARDS.md): APIs, sessions, verification, atomic scores, storage, identity, and retention.
4. [Posting and operations specification](POSTING_AND_OPERATIONS.md): scheduled posts, reconciliation, moderator controls, lifecycle events, and deployment.
5. [Agent work orders](AGENT_WORK_ORDERS.md): task ownership, dependency graph, integration boundaries, milestones, and priorities.
6. [Acceptance and test specification](ACCEPTANCE_AND_TESTS.md): executable scenarios, manual playtests, reliability tests, and release gates.

Treat these files as one specification. If an implementation choice conflicts across files, resolve it in a recorded decision before dependent agents continue. Do not independently invent scoring, API fields, clock rules, or Redis key names.

## Scope and priorities

| Priority | Required work |
| --- | --- |
| P0 | Core game, one complete reviewed map, deterministic replay, actual Reddit post, authenticated best-score leaderboard, safe publishing, essential mobile UX |
| P1 | Seven reviewed daily challenges, automatic rollover and recovery, archive, streaks, share sheet, moderator queue, cleanup, privacy controls, full launch hardening |
| P2 | Procedural challenge authoring, route ghosts, community village, additional cosmetic assets, optional opt-in result comments |

P0 and P1 define the launch product. P2 is explicitly outside the initial release. The deadline cut may ship fewer reviewed challenges, but must not remove identity checks, replay verification, publishing safeguards, or clear submission errors.

Do not add live multiplayer, rival bots presented as humans, combat, a crafting inventory, pay-to-win upgrades, external LLM calls, an external database, or an external cron service.

## Decisions to preserve

- A ranked round lasts exactly 60 seconds. Practice may pause; ranked time never pauses.
- Score is the integer number of logs banked. Construction consumes potential score and awards no points directly.
- Logs do not respawn. Every log is either on the map, carried, banked, or spent on construction.
- A carried train is a visual representation of inventory, not a separate chain of physics colliders.
- Deep river tiles are impassable in the first release. Empty swimming is deferred; it creates shortcut bypasses and stranded-cargo cases.
- Each day has one immutable manifest and one canonical Reddit post per subreddit installation.
- Players may retry without a daily attempt cap; only their highest accepted score counts.
- Tied scores share competition rank. Bridge count, play time, device, and submission time do not break ties.
- Logged-out players can practice. Ranked sessions require an authenticated Reddit identity before starting.
- Shared simulation verifies legal play and score, but does not establish that a human rather than a bot supplied legal inputs.
- Old posts retain their original challenge. After their competition window, they offer practice and archived results.

## Architecture

```mermaid
flowchart TD
  Post["Daily Reddit post"] --> Launch["HTML launch and results UI"]
  Launch --> Game["Phaser renderer and input controller"]
  Game --> Engine["Shared deterministic TypeScript simulation"]
  Launch --> API["Devvit Web Express API"]
  Game --> API
  API --> Verify["The same simulation for replay verification"]
  API --> Redis["Devvit Redis scoped to this installation"]
  Scheduler["Daily publisher and watchdog"] --> Publisher["Publication state machine"]
  Publisher --> Reddit["Reddit custom post API"]
  Publisher --> Redis
  Mod["Moderator content and recovery tools"] --> API
  Queue["Reviewed challenge manifests"] --> API
```

Use the current official Devvit Phaser starter, then pin its actual stable dependency versions and lockfile. Use TypeScript, Phaser, Vite, Express, Devvit Web, runtime request validation, a unit-test runner, and property-based tests. Phaser renders the game; it must not become the authority for gameplay physics. [Official template library](https://developers.reddit.com/docs/examples/template-library)

Suggested layout in the future game repository:

```text
src/shared/contracts/
src/shared/game/
src/shared/challenges/
src/client/game/
src/client/shell/
src/client/moderator/
src/server/routes/
src/server/services/
src/server/storage/
src/server/platform/
src/server/jobs/
content/templates/
content/dailies/
scripts/
tests/unit/
tests/property/
tests/integration/
tests/browser/
assets/
docs/
```

## Delivery milestones

| Milestone | Demonstrable exit condition |
| --- | --- |
| M0 Platform and contracts | A real Devvit post opens on desktop and mobile; Redis and moderator authorization work; contracts are committed |
| M1 Playable slice | Collect, build, bank, and finish one enjoyable round; its replay produces the same result in Node |
| M2 Ranked daily | Authenticated start, replay submission, atomic personal best, shared-rank leaderboard, and yesterday practice work |
| M3 Daily operations | A reviewed queue publishes automatically; duplicate execution, posting timeout, and midnight tests pass |
| M4 Launch quality | Seven reviewed days, touch controls, sharing, streaks, accessibility, retention, moderation, and recovery are complete |

A coordinator should integrate after every milestone. Parallelism accelerates independent modules, not unresolved game design.

## Time sensitive submission path

If entering Reddit's current Game of the Day event, its listed deadline is December 8, 2026 at 6 p.m. PST, which is December 9 at 7:30 a.m. IST. It asks for an app listing and a public working demo post. The organizer specifically prefers upload and playtest rather than submitting the app for broad publishing review during the event. [Official event](https://redditgameofday2026.devpost.com/)

Use the optional compressed schedule in the agent work orders only if that deadline applies. Do not confuse a public demo post with broadly publishing the app for review.

## First execution instruction

Give a coordinator agent this package and ask it to complete M0, freeze the shared contracts, and then assign the work orders. The coordinator should report the exact SDK versions, verified platform behaviors, passing tests, and remaining integration blockers. App registration, Reddit login, public posting, and publication remain deliberate account actions; the plan does not perform them.
