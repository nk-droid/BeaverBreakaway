# Beaver Breakaway daily challenge specification

## Daily identity

Use one UTC calendar day per challenge, opening at 00:00 UTC and closing at the next 00:00 UTC. This is 5:30 a.m. IST. The timezone is fixed for the first release, not inferred from the player's device.

Each subreddit installation has its own queue, canonical posts, scores, and streaks. No cross-subreddit global leaderboard is implied. Devvit Redis is scoped to each installation. [Redis storage documentation](https://developers.reddit.com/docs/capabilities/server/redis)

The daily number is computed from a stored launch date and UTC calendar difference. It must not depend on how many times a job executes. A missed publication can leave a gap in day numbers without assigning two different dates the same challenge.

## Immutable challenge contract

Freeze the full materialized map, not just a seed. A generator update must not change an old day's map.

```typescript
type DailyManifest = {
  schemaVersion: 1;
  challengeId: string;
  dailyNumber: number;
  dayKey: string;
  title: string;
  description: string;
  templateId: string;
  templateVersion: number;
  generatorVersion: string;
  rulesVersion: string;
  seed: number;
  opensAt: string;
  closesAt: string;
  durationTicks: 1800;
  world: {
    widthTiles: 24;
    heightTiles: 24;
    tileSizeUnits: 1024;
    tiles: number[];
  };
  playerStart: { positionX: number; positionY: number };
  lodge: { positionX: number; positionY: number; bankRadius: number };
  logs: Array<{ id: string; positionX: number; positionY: number }>;
  bridges: Array<{
    id: string;
    cost: number;
    cells: number[];
    anchors: Array<{ positionX: number; positionY: number }>;
  }>;
  contentHash: string;
};
```

The shared rules module defines geometry, direction table, speed, carry capacity, interaction radii, construction duration, and update order for each supported `rulesVersion`. Resolve all positions to integer world units before approval. No hidden client-generated gameplay values may enter ranked runs.

Compute `contentHash` from canonical JSON excluding the hash field itself. Validate manifest IDs, all field ranges, version support, and content hash on import and on server load. A hash identifies bytes; it does not prove the map is well designed or that an author is trustworthy.

## Content lifecycle

Content states are `DRAFT`, `VALIDATED`, `APPROVED`, and `FROZEN`.

- Drafts can be edited and simulated locally.
- Validation produces a report and identifies the exact content hash.
- Moderator approval applies to that hash. An edit clears approval.
- Freeze occurs before publication and creates the immutable day's manifest.
- Once frozen, changes require a new revision for a future day. An emergency defect voids the active competition instead of silently changing its map.

Only moderators can approve, replace an unpublished day, or void a competition. The client cannot self-approve content.

## Initial content set

Author at least seven reviewed days around five map families:

| Map family | Intended trade-off |
| --- | --- |
| The Shortcut | Spend a few logs to reduce repeated travel distance |
| Fork in the River | Choose between bridge investments with different return paths |
| Close to Home | Decide whether nearby free timber makes construction unnecessary |
| The Far Grove | Judge whether an expensive bridge will repay before time expires |
| Long Way Round | Compare a free winding route with shorter paid crossings |

Vary bridge costs, lodge position, open paths, and log clusters within the same controls and scoring system. Cosmetic palettes may accompany a daily theme but cannot be the only change.

Start with authored JSON manifests. Later, add a local seeded generator that produces candidates for review. The production midnight job must select approved content, not invoke an LLM or generate and trust a new level on demand.

## Content validation

Reject a candidate unless all structural checks pass:

1. Dimensions and all array lengths match the schema; tile IDs and coordinates are valid.
2. Every entity and bridge has a unique ID; all logs lie on valid, non-solid land.
3. The player starts in a legal position connected to the lodge.
4. Each bridge spans water and connects two legal anchors; its cells do not overlap another bridge or the lodge.
5. Pickups and bridge activation zones cannot overlap the deposit zone.
6. At least one nonempty collection-and-bank route is possible without building.
7. At least one bridge investment can be funded from reachable resources; intended regions are not resource-locked.
8. The manifest remains below configured entity and payload limits. Start with at most 96 logs and three bridges.
9. Deterministic scripted routes can complete full replay verification.
10. The map does not unintentionally favor one device's visibility or input scheme.

Generate a review report with baseline strategies: nearby banking, nearest bridge first, highest-density grove first, and conservative capacity-sized trips. Record route duration, deposited logs, spent logs, and unreachable resources. These strategies sample the design space; they are not an optimal solver.

A reviewer should play both mobile-style and keyboard input before approving. Initial challenge medal thresholds, if displayed, are manually reviewed against these tests; do not label them mathematically optimal.

## Freeze and loading

Store the full manifest in Redis and keep a compact reference in the Reddit post. The post data should contain only `kind`, `challengeId`, `dayKey`, `contentHash`, and `rulesVersion`. Post data is public, limited to small JSON, and must contain no session secrets or user records. [Post data documentation](https://developers.reddit.com/docs/capabilities/server/post-data)

On bootstrap, derive the post ID from trusted Devvit context, resolve its stored challenge reference, and compare against the post data. A request body or URL parameter cannot redirect a ranked session to an arbitrary challenge.

If the manifest is missing, malformed, voided, or references unsupported rules, do not substitute a new seed. Explain the issue and offer another available practice challenge.

Retain a versioned rules registry for the archive window. If an old engine version cannot be kept runnable, display that archive entry and its results without falsely offering equivalent gameplay.

## Competition lifecycle and midnight

Competition states are derived from server timestamps and control flags: `SCHEDULED`, `OPEN`, `GRACE`, `FINAL`, or `VOID`.

- A ranked run's assigned start time must be before `closesAt`.
- Each run lasts 60 seconds and has a 15-second submission allowance after its scheduled finish.
- The latest possible submission deadline is less than 75 seconds after the daily close.
- First receipt of a validly bound submission reserves its original receipt timestamp. Verification must finish within a bounded processing window.
- Use `closesAt + 120 seconds` as the finalization boundary, leaving room for the last submissions and bounded verification.
- After finalization, do not accept new ranked scores. Earlier challenge posts launch practice only.
- If the scheduler is late, the API still enforces these time rules. A delayed finalizer does not extend competition.

An old-day run can finish after the new day opens. Keep it tied to the old manifest and old leaderboard. A player may abandon it to start today's challenge; they cannot convert its result into a new-day score.

## Queue exhaustion and missed days

Do not silently recycle yesterday's map as a fresh ranked day. Keep a queue-depth warning in moderator tools when fewer than three approved future days remain.

If no approved challenge exists at midnight, stop new ranked starts, show a clear unavailable state, and retain archive practice. Allow a moderator to explicitly approve an emergency reviewed manifest and publish it for the remainder of that UTC day. Mark a late start honestly rather than resetting the closing time without notice.

## Required authoring tools

- `validate-challenge`: schema, topology, resource feasibility, and version checks.
- `simulate-routes`: run baseline input scripts and export scores and route thumbnails.
- `preview-challenge`: launch a local map without public Reddit writes.
- `prepare-daily-batch`: produce a reviewable future queue from selected templates.
- Moderator import and preview: validate a bounded JSON payload and approve its exact hash.

A visual drag-and-drop level editor is P2. Do not make it a dependency of the first seven daily challenges.
