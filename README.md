# Beaver Breakaway

A 60-second daily log-hauling game for Reddit, built with Devvit Web, Phaser, Hono and TypeScript.

Every player in a subreddit gets the same river valley each UTC day. Collect a train of logs, haul it home to the lodge to bank it, or spend some of it on a bridge that shortens every later trip. The ranked daily is a **live race**: everyone online plays the map together, up to 8 beavers a round, with a new round every minute. Your best verified match of the day goes on the subreddit's leaderboard.

## How it plays

- Walk over logs to pick them up, up to 12 at a time. They follow you as a train.
- Enter the lodge's ring to bank everything you carry. One banked log is one point; logs still carried when time runs out score nothing.
- At a bridge marker, press Build (Space, E or the button) to spend the bridge's cost in logs. Construction takes half a second, and the bridge stays open for the rest of the round. Building scores nothing by itself; it only shortens later trips.
- Rivers are too deep to swim. Logs never respawn.
- A ranked round is exactly 60 seconds and cannot pause. Retry as often as you like; only your best verified score counts. Tied scores share a rank (1, 1, 3).
- In a live race, logs and bridges are shared: anyone can cross a bridge anyone built. Bump a beaver that is carrying logs and up to 3 fly loose for anyone to grab (no bumps near the lodge).
- On phones the camera follows your beaver, and a mini-map shows the whole valley: logs left, home, bridges and every beaver.
- Logged-out visitors can practice, and can race live as a guest under a friendly stand-in name ("Mossy Otter"). Guests are scored in the race but never ranked: the daily leaderboard needs a Reddit account.

## Features

- One reviewed, immutable challenge per UTC day, published as one canonical post per subreddit
- Live races of up to 8 players over Devvit realtime: clients share only input samples, run the same deterministic multi-beaver engine with rollback, and the server replays every player's stored inputs to score the match
- Server-verified scores: the client sends only its input samples, and the server replays them with the same engine
- Daily leaderboard with shared ranks, archive of past days as practice, streaks, native sharing
- Seven reviewed launch maps across five map families, each balanced with engine-driven route simulation
- Moderator tools: content queue with exact-hash approval, safe publishing and recovery, void, exclusions, audit and health
- Keyboard and touch controls, a zoomed follow camera and mini-map on phones, reduced motion, sound toggle, 44 px targets, colour-blind-safe player colours with a hat for each slot, and every racer named on screen (a marker shape for each slot on the mini-map)
- Privacy page and complete deletion of your stored data

## How it is built

| Folder | What it holds |
| --- | --- |
| `src/shared/contracts` | The frozen contracts: manifest schema, rules registry and direction table, API types, timing, Redis keys, platform ports |
| `src/shared/game` | The deterministic fixed-tick engine (integer maths, no clock or randomness) |
| `src/shared/challenges` | Map templates, materializer, content validator and the route-simulation autopilot |
| `src/server` | Hono routes, ranked sessions, replay verification, atomic scores, publication state machine, jobs, moderation |
| `src/client` | Feed card, shell and screens, input, the Phaser game and the moderator panel |
| `content` | Templates, the reviewed launch-week dailies and their review reports |
| `docs` | The specification (`docs/spec`), decision log, performance results, platform verification and content review |

The client, server, content tools and tests all use one engine, so they cannot disagree about a rule. Contract changes go through `docs/DECISIONS.md` first. Any change that affects movement, collection, construction or scoring needs a new rules version and new replay fixtures.

## Commands

Node 24 or newer.

```sh
npm install
npm run check            # typecheck, lint, unit and integration tests, property tests, content, bundle drift, build
npm run test:browser     # real-Chrome tests (set CHROME_PATH if Chrome is elsewhere)
npm run preview          # local harness on :4801 with the in-memory platform (no Reddit writes)
npm run simulate:content # re-run route simulation and review reports
npm run dev              # devvit playtest on the test subreddit
```

There is intentionally no publish script. Uploading, enabling scheduled public posting and app review are deliberate operator actions.

## Moderators

Subreddit menu: **Post today's daily** (safe to repeat; never posts twice), **Moderator tools** (opens today's post, where the panel lives), and **Platform check** (test subreddit only).

Automatic posting starts disabled. To launch: import the bundled drafts, review and approve each day's exact hash, set the launch day, then enable posting.

## Status

See `docs/RELEASE_CHECKLIST.md`. The app is registered and runs as a private playtest on the test subreddit; local and automated gates pass. Live multiplayer still needs a real playtest with several Reddit accounts in one round. Nothing has been deployed publicly, scheduled posting is off, and no app review has been submitted.
