# Beaver Breakaway agent work orders

## Coordinator responsibilities

The coordinator owns integration, scope, shared contracts, dependency versions, root configuration, and the final release checklist. Assign bounded tasks only after their upstream contracts are usable. Agents should edit their owned files directly in their assigned working copy and report changed files, tests, and unresolved assumptions.

Do not let several agents independently scaffold the project, edit `devvit.json`, change package versions, define the same types, or implement different scoring rules.

No task below authorizes an agent to use employer or institutional code, upload private data, log into an unrelated account, publish publicly without the intended operator's approval, delete a production post, or submit app-review forms.

## Repository setup

Use a new standalone repository named `beaver-breakaway`. Its final location is an operator choice; it is not the current blog repository. Copy this plan into its `docs/` directory before implementation and add a brief root agent instruction file pointing to the accepted contracts and test requirements.

Expected scripts are `dev`, `build`, `typecheck`, `lint`, `test`, `test:property`, `test:browser`, `validate:content`, `simulate:content`, and `check`. Adapt exact commands to the actual starter rather than inventing unsupported Devvit CLI flags.

Use local deterministic fixtures for automated development. The coordinator alone owns real-platform smoke tests and deployment configuration until delegates are explicitly assigned those actions.

## Dependency graph

```mermaid
flowchart TD
  A00["A00 Platform spike and contracts"] --> A10["A10 Deterministic engine"]
  A00 --> A20["A20 Client shell and input"]
  A00 --> A30["A30 Storage and ranked API"]
  A00 --> A40["A40 Reviewed challenge content"]
  A00 --> A50["A50 Daily publishing"]
  A10 --> A21["A21 Playable client integration"]
  A20 --> A21
  A10 --> A31["A31 Replay verifier and atomic scores"]
  A30 --> A31
  A10 --> A41["A41 Content route validation"]
  A40 --> A41
  A31 --> A60["A60 Results and leaderboard UX"]
  A21 --> A60
  A50 --> A70["A70 Moderator and operations UI"]
  A41 --> A70
  A60 --> A80["A80 Full integration and launch gate"]
  A70 --> A80
```

## Work orders and file ownership

| Task | Owner scope | Deliverables | Acceptance gate |
| --- | --- | --- | --- |
| A00 | Root config, `src/shared/contracts/`, platform spike | One scaffold; pinned SDK; validated contract schemas; platform adapter interfaces; actual test post | M0 smoke checks pass; all workers consume one contract version |
| A10 | `src/shared/game/`, engine unit and property tests | Fixed-tick engine, movement, collection, banking, construction, events, replay, state hashing | Determinism and conservation tests pass; no UI or SDK imports |
| A20 | `src/client/shell/`, client input adapters | Launch, help, loading/errors, responsive layout, quantized keyboard/touch controls | Mocked boot works on small mobile and desktop; accessible controls |
| A21 | `src/client/game/`, presentation assets | Phaser scene, engine binding, path-following train, bridge preview, HUD, audio and effects | One map is fully playable and its captured transcript replays identically |
| A30 | `src/server/storage/`, `src/server/platform/`, session service and session routes | Repository adapters, session creation/abandon, identity guards, rate limiting, fake-clock tests | Concurrent starts cannot create two active sessions; foreign users are refused |
| A31 | Submission and leaderboard services/routes, ranking integration tests | Bounded verifier integration, idempotent receipts, best-score transaction, score buckets, shared ranks | Concurrent, reordered, duplicate, and lost-response scenarios pass |
| A40 | `content/templates/`, `content/dailies/`, content schemas and authoring scripts outside engine | Seven draft maps, map names and strategic descriptions, materialization, approval hashes | Structural validation passes and manifests are reproducible |
| A41 | Route-simulation scripts and content review reports | Baseline route fixtures, balance report, reviewed challenge queue | No softlocks; at least several genuinely different investment decisions |
| A50 | `src/server/jobs/`, publication service and publication tests | Daily task, watchdog, cleanup, publication state machine, reconciliation adapters | Duplicate jobs cannot blindly create duplicate posts; uncertain create does not retry write |
| A60 | Results, rankings, archive and profile UI; profile service/routes | Verified/pending/practice states, shared ranks, streaks, native sharing, archive loading | UI never presents failed persistence as accepted or migrates local guest scores into rankings |
| A70 | `src/client/moderator/`, moderator routes and audit service | Content queue, approval, publishing recovery, voiding, score exclusions, operator health | Every route independently checks role; frozen days cannot be silently edited |
| A80 | Integration fixtures, browser tests, documentation, final configuration | Full real-platform test report, performance measurements, privacy/help, release checklist | All P0 and intended P1 release gates pass |

Before starting a task, create a precise write-set assignment. For example A30 owns session routes, while A31 owns submission and leaderboard routes; neither rewrites the other's index files. The coordinator registers exported routers and resolves shared index changes.

## Shared contract gate

Before parallel implementation, the coordinator must freeze:

1. Manifest and rules schemas, content hash serialization, and supported versions.
2. Exact input sample shape, direction table, fixed-tick order, and summary fields.
3. Error envelope, route names, identity expectations, and session lifecycle.
4. UTC day boundaries, submission allowances, finalization timing, and archive behavior.
5. Redis key constants, retention values, score-bucket semantics, and transaction adapter interfaces.
6. Publication states, reconciliation outcomes, platform adapter contracts, and moderator authorization interface.

Workers may propose changes, but must not silently alter a frozen contract. Record an accepted decision, update the schemas and fixtures together, and notify dependent workers before integration.

## Copyable worker prompt

Use this template with a task's actual identifier and owned paths:

> Implement task A10 from the Beaver Breakaway plan. Read the master README, GAMEPLAY.md, the shared contracts, and relevant acceptance cases before editing. Own only src/shared/game and its engine tests. Use the existing scaffold and dependency versions. Do not add a UI, network calls, platform SDK imports, or alternative scoring rules. Implement the task, add and run focused tests, and report changed files, test results, and any unresolved contract issue. If another task's files must change, propose the required interface change to the coordinator instead of overwriting them. Do not deploy or make Reddit writes.

Create equivalent focused prompts for the other tasks; do not give every worker the entire repository as an unrestricted write scope.

## Integration procedure

- Integrate A00 before any independent scaffold work.
- Review each worker's changed paths and run its focused suite before accepting it.
- Run all shared deterministic fixtures after any engine or schema change.
- Integrate through adapters and small router exports rather than letting workers rewrite root files.
- Maintain one checked-in decision log for tuning or contract changes.
- Keep generated build output, credentials, test recordings, and temporary fixtures out of source unless explicitly needed.
- Do not declare a milestone complete from screenshots, mocked SDK responses, or a successful build alone when its exit gate requires real Reddit behavior.

## Milestone task list

### M0 Platform and contracts

- Confirm the current stable Phaser starter, actual SDK exports, and `devvit.json` schema.
- Verify inline launch, expanded gameplay view, trusted user context, Redis read/write, transaction behavior, custom post creation, and an accelerated scheduled task in a test subreddit.
- Verify what logged-out players can access and what moderator checks the installed SDK exposes.
- Record publication permissions, scheduling timezone observations, request limits, and production/test separation.
- Commit the contracts and fixture manifest before splitting workers.

### M1 Playable slice

- Complete engine and keyboard/touch movement, collection, building, banking, and timeout.
- Connect a recorded client transcript to a Node replay test.
- Conduct the graybox playtest before commissioning a large art set.
- Tune a starting map until bridge decisions make sense and first rewards arrive quickly.

### M2 Ranked daily

- Start a server-bound round and record only sampled controls.
- Verify score on the server, store best atomically, and show accepted versus pending status.
- Implement tie ranking, authentication boundaries, version checks, and old-post practice.
- Test simultaneous tabs, repeated requests, lower scores arriving after higher scores, and midnight runs.

### M3 Automated operations

- Import and approve the first content queue; freeze maps on publication.
- Create the daily post, watchdog, and moderator fallback through one publication service.
- Exercise confirmed creation, timeout ambiguity, storage failure after creation, and post removal.
- Finalize rankings on time even if job execution is late; process bounded cleanup batches.

### M4 Launch quality

- Finish seven reviewed challenge days, streaks, archive, native sharing, and operator controls.
- Replace graybox art with the limited production asset set and test readability on real devices.
- Measure load, rendering, replay verification, storage, and transaction behavior.
- Prepare the privacy page, controls help, app listing information, demo post, and a clear walkthrough.

## Optional compressed event schedule

If the current December 8 PST event deadline applies, use this as a scope-control sequence, not a promise that agents can complete unbounded work:

| Date in IST | Required outcome |
| --- | --- |
| Dec 3 | Contracts and platform spike |
| Dec 4 | Playable graybox on Reddit and matching replay |
| Dec 5 | Ranked daily, leaderboard, first reviewed content queue |
| Dec 6 | Scheduled posts, recovery, rollover, and negative tests |
| Dec 7 | Mobile polish, sharing, content playtests, stable public demo |
| Dec 8 | Regression run, submission links, explanatory materials, contingency buffer |

Do not wait until submission day to create a real Reddit post. If behind schedule, cut procedural generation, ghost replays, community progression, comments, extensive cosmetics, and the visual editor first. Ship three genuinely reviewed daily maps rather than seven untested ones if necessary, and state the available queue honestly.

Do not cut replay verification, canonical-post binding, moderator authorization, duplicate-post safeguards, a functioning daily transition, or clear failure states.
