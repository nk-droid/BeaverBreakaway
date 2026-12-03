# Release checklist and milestone status

Status as of 2026-12-04. "Done" means verified by automated tests or by the coordinator's own inspection. "Pending (platform)" needs the real Reddit playtest, which is blocked on app registration (see `docs/PLATFORM_VERIFICATION.md`). "Pending (people)" needs human playtesters. Nothing here is marked done on the strength of screenshots or mocked SDK responses alone where the gate requires real Reddit behaviour.

## Milestones

| Milestone | Exit condition | Status |
| --- | --- | --- |
| M0 Platform and contracts | A real Devvit post opens on desktop and mobile; Redis and moderator authorization work; contracts committed | Contracts **done** (C1, now C5 additively). Real post, mobile, Redis and moderator checks **pending (platform)**: probe and checklist ready |
| M1 Playable slice | Collect, build, bank and finish one round; its replay produces the same result in Node | **Done**: browser test G12 replays a keyboard-played round in Node to the identical summary and hash. Graybox playtest **pending (people)** |
| M2 Ranked daily | Authenticated start, replay submission, atomic personal best, shared-rank leaderboard, yesterday practice | **Done** locally (unit, integration, property, browser, cross-lane e2e). On real Reddit **pending (platform)** |
| M3 Daily operations | A reviewed queue publishes automatically; duplicate execution, posting timeout and midnight tests pass | **Done** locally (P01–P12, midnight suites, e2e). Real scheduler UTC timing **pending (platform)** |
| M4 Launch quality | Seven reviewed days, touch controls, sharing, streaks, accessibility, retention, moderation, recovery | **Done** locally. Real-device readability, frame rate and share sheet **pending (platform)** |

## Release checklist (ACCEPTANCE "Release checklist")

| Item | Status |
| --- | --- |
| Graybox playtest targets reviewed with observed results | **Pending (people)**: five new players; first-deposit, bank-versus-build understanding and retry targets. The autopilot shows a 3.4 s first deposit on the intro map, which is a heuristic, not a player result |
| Shared engine fixtures pass in Node and browser | **Done** (seven golden replays; G12 and G13 browser tests) |
| At least one strategic bridge decision is visible and understandable without explanation | Engine evidence **done** (`docs/content-review.md`: seven different best decisions). Understandability **pending (people)** |
| Every released daily map is validated and approved at its current hash | Validated **done** (8/8 manifests, check 9 on 62 routes). Approval happens on the server by a moderator: **pending (platform)** |
| Real Reddit post, mobile play and ranked scores work end to end | **Pending (platform)** |
| Daily and watchdog jobs configured once, UTC behaviour confirmed, manual fallback tested | Configured once **done** (`devvit.json`); manual fallback **done** locally; UTC confirmation **pending (platform)** |
| Midnight, duplicate request, uncertain post creation and transaction-race suites pass | **Done** locally. Real transaction conflict semantics **pending (platform)** (D-014) |
| Tied ranks, old-post practice, streaks, exclusions and user data deletion behave correctly | **Done** locally |
| No credential, private dataset, unlicensed asset or fake player activity included | **Done**: all art is hand-authored SVG or procedural; no credentials in the repo. Seeded players exist only in the local harness |
| Privacy, controls, failure messages and moderator recovery documentation available | **Done** (in-app privacy page, help, README, decision log) |
| App listing and demo post point at the intended working version | **Pending (platform)**: operator action |
| Event submission uses the organizer's requirements, not an assumed app-review step | **Pending**: operator action. Nothing has been submitted or published |

## Stop-release gates (must hold)

| Gate | Status |
| --- | --- |
| Scores cannot be forged through client totals | Holds: the server accepts only input samples and replays them (R05, R08, R15 tests) |
| Jobs cannot blindly repost after uncertainty | Holds: unknown outcomes go to reconciliation (P04–P08, randomized safety model) |
| Moderator actions have server checks | Holds: every `/api/mod/*` route and menu endpoint checks moderator status server-side (forged-flag matrix test) |
| Gameplay rules cannot differ between client and verifier | Holds: one shared engine (G12, cross-lane e2e score and hash equality) |
