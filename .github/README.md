# Beaver Breakaway

**Your shortcut is everyone's shortcut.**

Race through a river valley inside Reddit. Collect a train of timber, haul it home to score, or spend your logs on a bridge that your rivals can use too. You have sixty seconds to make the biggest haul.

<p align="center">
  <img src="../docs/media/overview.gif" width="800" alt="Beaver Breakaway gameplay: collect a train of logs, race other beavers and bank your haul at the lodge" />
</p>

<p align="center">
  <img alt="Built on Reddit Devvit Web" src="https://img.shields.io/badge/Reddit-Devvit%20Web-FF4500?logo=reddit&amp;logoColor=white" />
  <img alt="Phaser 4" src="https://img.shields.io/badge/Phaser-4-8A2BE2" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&amp;logoColor=white" />
</p>

<p align="center">
  <b>60 seconds</b> · <b>up to 8 beavers</b> · <b>7 river valleys</b> · <b>a new daily challenge</b>
</p>

[Play today's daily](https://www.reddit.com/r/beaver_breakaway_dev/new/) · [Reddit app](https://developers.reddit.com/apps/beaver-breakaway) · [Community](https://www.reddit.com/r/beaver_breakaway_dev/)

---

## Collect. Build. Bank.

1. **Collect a train.** Walk over logs to pick them up. Carry up to twelve at once.
2. **Choose your route.** Bank the haul now, or spend some of it on a bridge. A shortcut helps everyone in your race, including the beaver chasing the same grove.
3. **Bring it home.** Enter the lodge's ring to bank your whole train. Each banked log is one point. Timber still carried when the minute ends scores nothing.

The river is impassable until a crossing opens. Logs are shared and do not respawn within a round. Outside the lodge's protected area, a bump can scatter up to three carried logs for anyone to grab.

## Race the valley together

| Mode | What to expect |
| --- | --- |
| **Live daily** | Up to eight beavers share one valley. New sixty-second rounds start every minute. Logs, bridges and bumps belong to that round. |
| **Guest race** | Join live under a friendly stand-in name. Your haul counts in the match; a Reddit account is needed for the daily ranking. |
| **Practice** | Learn today's route or revisit an earlier day's map. Pause or end a practice run at any time. Practice scores stay out of the daily board. |

Retry as often as you like. The server verifies each race by replaying its stored inputs. Only your best verified haul of the day enters the subreddit leaderboard. Equal scores share a rank: 1, 1, 3.

## A fresh route every day

A daily challenge arrives at **00:00 UTC** with its own numbered Reddit post. The rotation contains 98 template entries across seven base valleys: **Mill Creek, Hearth Meadow, Beaver Fork, Oxbow Bend, The Far Grove, Split Rock and Stepping Stones**.

Different river bends, log clusters and bridge costs change the decision. An expensive crossing may never pay for itself on one map; another rewards building early. Each published map is frozen to its date, so an old post keeps its original challenge and becomes practice when its competition closes.

## Controls and comfort

| Device | Move | Build |
| --- | --- | --- |
| **Desktop** | WASD or arrow keys | Space or E |
| **Phone / tablet** | Bottom-centre joystick, or choose Pad in Settings | Double-tap the joystick near a bridge marker; Pad keeps a Build button |

Desktop play keeps the map clear of movement buttons. On touch devices the map fills the screen, with a faint joystick at the bottom centre. Drag to steer and double-tap it to build; a single tap does not build. The following camera and mini-map help you find logs, crossings and the way home.

Sound and motion preferences are in Settings. Names, hats and mini-map marker shapes help identify racers beyond colour alone. Privacy and stored-data deletion controls are available in the game.

## Built for Reddit

The daily post is the entrance: preview the valley, see its strategic twist and open the game directly from the feed. Compare verified best hauls on your community's daily board, keep a streak, and come back for tomorrow's route.

Daily publication and a repeating watchdog keep one canonical post tied to each date. Moderators can review content, pause future posting, inspect health, recover a failed publication and manage ranking exclusions from the in-game tools.

## Run locally

Node **24+**.

```sh
npm ci
npm run build
npm run preview       # local game on :4801
```

The preview uses an in-memory Reddit platform and makes no real Reddit writes.

```sh
npm run check         # types, lint, tests, content validation and production build
npm run test:browser  # gameplay checks in Chrome
npm run dev           # Devvit playtest on your configured test subreddit
```

Built with **Devvit Web, Phaser 4, TypeScript, Hono, Vite, Redis and Devvit realtime**. The same deterministic engine runs on the client and verifies the result on the server.
