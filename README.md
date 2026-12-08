# Beaver Breakaway

**Your shortcut is everyone's shortcut.**

Beaver Breakaway is a sixty-second daily log-hauling race that runs right inside Reddit posts. Collect a train of timber, sprint back to the lodge to bank points, or spend carried logs on a river bridge that opens fresh groves — knowing rivals can cross the shortcut you paid for.

![Beaver Breakaway: spend logs to build a shared river bridge, race rivals across, and haul timber home before sixty seconds expire](https://raw.githubusercontent.com/nk-droid/BeaverBreakaway/main/docs/media/overview.gif)

![Built on Reddit Devvit Web](https://img.shields.io/badge/Reddit-Devvit%20Web-FF4500?logo=reddit&logoColor=white)
![Phaser 4](https://img.shields.io/badge/Phaser-4-8A2BE2)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![License: BSD-3-Clause](https://img.shields.io/badge/license-BSD--3--Clause-blue)

**60-second live races** · **up to 8 beavers** · **shared bridges & timber** · **98 daily templates across 7 valleys** · **server-verified scores** · **daily archive & practice**

[Play today's daily](https://www.reddit.com/r/beaver_breakaway_dev/new/) · [Reddit app](https://developers.reddit.com/apps/beaver-breakaway) · [Community](https://www.reddit.com/r/beaver_breakaway_dev/)

---

## How it plays

1. **Collect a train.** Walk over fallen logs to pick them up automatically, carrying up to twelve at once.
2. **Build or bank.** Return to the lodge's ring to bank your carried logs for one point each, or spend carried logs at a river marker to build a shortcut.
3. **Beat the buzzer.** Anything still trailing behind you when the sixty-second clock hits zero scores nothing.

| Mechanic | How it works |
| --- | --- |
| **Timber train** | Collect up to twelve logs at a time. Logs are shared across the valley and do not respawn during a round. |
| **Shared bridges** | Spending logs at a crossing opens it permanently for that round — for you and every rival in your race. |
| **Bumps & spills** | Colliding with another loaded beaver outside the lodge safe zone can spill up to three carried logs for anyone to grab. |
| **Lodge safe zone** | Inside the lodge's perimeter ring your carried haul is protected and immediately banked. |
| **Shared river** | The river is impassable until a bridge is built, turning expensive crossings into a strategic social dilemma. |

![Three players share Hearth Meadow live as a five-log bridge opens across the river](https://raw.githubusercontent.com/nk-droid/BeaverBreakaway/main/docs/media/shared-bridge.jpg)

---

## Race the valley together

| Mode | What to expect |
| --- | --- |
| **Live daily** | Up to eight beavers race in the same sixty-second round. New rounds align to the minute and share logs, bridges and bumps. |
| **Guest race** | Join live under a stand-in name without signing in. Your haul counts in the race; a Reddit account enters the daily board. |
| **Practice** | Learn today's route solo or revisit earlier dated posts anytime. Pause or restart without affecting ranked results. |

Retry as often as you want while the UTC day is open. Only your single highest verified haul counts toward the daily ranking, and equal scores share a rank (`1, 1, 3`).

![Four-player verified daily leaderboard on r/beaver_breakaway_dev](https://raw.githubusercontent.com/nk-droid/BeaverBreakaway/main/docs/media/leaderboard.jpg)

---

## Built for Reddit

### Daily challenges

- **Fresh valley at 00:00 UTC.** Each competition day publishes its own numbered Reddit post with an embedded map preview, strategic twist and live rank summary.
- **98-entry rotation across 7 base valleys:** **Mill Creek, Hearth Meadow, Beaver Fork, Oxbow Bend, The Far Grove, Split Rock and Stepping Stones**, tuned so different river bends and bridge costs change whether building early pays off.
- **Frozen archive.** Once a UTC competition window closes, its dated post freezes into **Practice / Final** so past routes stay playable forever.

![Beaver Breakaway daily card inside the r/beaver_breakaway_dev Reddit feed](https://raw.githubusercontent.com/nk-droid/BeaverBreakaway/main/docs/media/daily-post.jpg)

### Community & operations

- **Daily leaderboard & streaks.** Compare verified best hauls per subreddit and track daily participation streaks.
- **Built-in moderator tools.** Automatic daily publishing and a repeating watchdog keep one canonical post tied to each date, while moderators can inspect health, queue upcoming days, recover a missing post and audit rankings in-game.

---

## Controls and comfort

| Device | Move | Build |
| --- | --- | --- |
| **Desktop** | `WASD` or arrow keys | `Space` or `E` at a bridge marker |
| **Phone / tablet** | Bottom-centre joystick (or **Pad** in Settings) | Double-tap the joystick near a marker (or tap **Build** in Pad mode) |

Desktop play keeps the arena uncluttered with no on-screen D-pad overlays. On touch screens the valley expands full-bleed with an unobtrusive bottom-centre thumbstick. **Settings** includes **Performance mode**, **Sound**, **Motion** (`Auto` / `Less` / `Full`), **Touch controls**, **Rules**, and **Privacy and your data** retention/deletion controls.

---

## Fair play

The client and server run the exact same deterministic movement, pickup, construction and bump simulation.

- Clients stream compact timed input samples rather than submitting self-reported scores.
- When a live round ends, the server replays every racer's verified input transcript with deterministic tie-breaking and tallies the official standings.
- Privacy settings let signed-in and guest players inspect stored retention windows or delete their player records directly in-game.

---

## Development

**Stack:**
- [Devvit Web](https://developers.reddit.com/docs) (`0.15.6`) for Reddit posts, Redis, triggers, scheduler and realtime;
- [Phaser 4](https://phaser.io) (`4.2.1`) for WebGL/Canvas valley rendering;
- [Hono](https://hono.dev) (`4.13.17`) for server routes;
- TypeScript and Vite.

```text
src/shared/   Deterministic race engine, route scoring and 98 daily valley templates
src/client/   Feed splash card, live HUD, Phaser gameplay scene, lobby, leaderboard and mod tools
src/server/   Hono API, Devvit realtime matchmaking, input replay verifier and daily scheduler
```

**Requirements:** Node.js `24+` and a Reddit account logged in to the Devvit CLI (`npm run login`).

| Command | What it does |
| --- | --- |
| `npm install` | Installs project dependencies. |
| `npm run preview` | Starts the local simulation preview on port `4801` with in-memory Reddit mocks. |
| `npm run check` | Runs typecheck, ESLint, unit/integration/property tests, content validation and production Vite build. |
| `npm run test:browser` | Builds the bundle and runs headless Chrome live gameplay tests. |
| `npm run dev` | Starts `devvit playtest` against your configured test subreddit. |
| `npm run upload` | Runs `npm run check` and uploads a new Devvit build. |

---

## License

[BSD-3-Clause](https://github.com/nk-droid/BeaverBreakaway/blob/main/LICENSE)
