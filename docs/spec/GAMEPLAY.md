# Beaver Breakaway gameplay specification

## Player objective

Bank as many logs as possible in 60 seconds. Carrying logs increases the amount available for the next deposit, while building a bridge consumes carried logs to improve future collection routes. A good map supports a meaningful choice between immediate deposits and investing in access or shorter travel.

The baseline game should be satisfying before daily scheduling or progression is attached. Test the loop with plain shapes before polishing sprites.

## Initial rules and constants

These are starting tuning values, not measured fun or performance results. Store them in the immutable rules configuration, never in unrelated UI constants.

| Setting | Initial value or rule |
| --- | --- |
| Round duration | 60 seconds |
| Simulation frequency | 30 fixed ticks per second, 1,800 ticks per round |
| Input frequency | 10 samples per second, exactly 600 samples per complete run |
| Rendering | Request-animation-frame rendering with interpolation; no effect on scoring |
| World | 24 by 24 tiles, displayed in a fixed square world viewport |
| Position units | Integers, 1,024 units per tile |
| Movement | Approximately 3.75 tiles per second, using a committed integer direction table |
| Player collision radius | Approximately 0.28 tile |
| Pickup radius | 0.70 tile from the player center |
| Lodge bank radius | 1.10 tiles from its deposit center |
| Bridge activation distance | 1.00 tile from a bridge anchor |
| Carry limit | 12 logs, visible in the HUD |
| Build duration | 15 simulation ticks after construction starts |
| Bridge costs | Positive integer, initially 2 to 5 logs; authored per challenge |
| Log value | One banked log equals one point |
| Respawn | None |
| Initial inventory | Zero logs in the normal launch maps |
| Terrain | Land and open bridges are walkable; water, trees, and solid scenery block movement |

Any later change that affects movement, collision, pickup, construction, or scoring requires a new rules version and new replay fixtures. Do not change a live challenge's rules.

## Collection and carrying

1. The player automatically picks up an available log within pickup radius, provided inventory is below capacity.
2. Give each collectible a stable unique ID. If several qualify on the same tick, process them in stable ID order.
3. Remove a picked-up log from the world immediately and append its ID to carried inventory.
4. Render carried logs along the player's recorded path, with consistent spacing and a small rope animation.
5. The authoritative collider is the beaver alone. Do not implement spring physics, trailer collisions, train theft, or falling cargo in the first release.
6. When full, leave nearby logs on the map. Display a brief full-capacity hint without interrupting movement.

The visual train must not suggest that terrain can steal logs. Path-following and overlapping sprite corrections are presentation concerns only.

## Banking

- Entering the lodge's deposit zone banks all carried inventory in one deterministic action.
- Move those IDs to the banked collection, increment score by their count, and clear carried inventory.
- Trigger feedback once for that deposit, not on every frame spent inside the zone.
- Authoring validation must keep pickups and bridge interaction zones away from the lodge's deposit zone.
- A zero-log visit does not count as a delivery, award a reward, or trigger an animation.
- Only deposits completed before the simulation ends count. Logs still carried at timeout score zero.
- Show a clear return-home warning near the end, but do not introduce a final double-points multiplier.

## Building bridges

Bridge states are `CLOSED`, `BUILDING`, and `OPEN`.

1. When near either valid anchor of an unbuilt bridge, show its cost and placement preview.
2. If several anchors are eligible, choose nearest squared distance, then bridge ID for a stable tie-break.
3. A build press succeeds only if the bridge is closed and enough logs are carried.
4. Consume the required number of logs from the end of carried inventory immediately and record them as spent.
5. Lock movement during the next 15 simulation ticks. Inputs can still be sampled but do not move the player during construction.
6. On completion, make exactly the predefined bridge cells walkable. The bridge cannot be removed or rebuilt that run.
7. If the round ends during construction, the materials remain spent and the bridge remains incomplete.
8. A failed build press spends nothing and returns a short reason such as move closer or need one more log.

Bridges must span actual river gaps with walkable anchors. There is no free-placement construction editor. Bridge construction itself does not award points.

## Simulation design

The shared engine must import no Phaser, DOM, Reddit SDK, network, audio, wall-clock, or filesystem modules.

Represent directions as an index into a committed table of 256 integer movement vectors; index 256 means idle. Desktop and touch input use the same quantization. Generate the table once with a script and commit it; do not compute trigonometric movement differently on client and server.

Use a fixed update order:

1. Read this tick's input sample when the tick is divisible by three. A build flag is a one-shot action at that sample, not a held action.
2. If already constructing, decrement construction ticks, complete when due, and skip movement for this tick.
3. Otherwise apply movement, resolve X then Y against blocked tiles, and clamp within world bounds.
4. Collect eligible logs in stable order.
5. Process a new build action if not already constructing.
6. Process a nonempty deposit if inside the lodge zone.
7. Emit ordered gameplay events, update metrics, and increment the tick.
8. After exactly 1,800 ticks, enter finished state and reject additional actions.

For input sample `sample`, apply its direction for simulation ticks `sample * 3` through `sample * 3 + 2`. Missing, duplicate, non-integer, or out-of-order samples are invalid submissions. A complete replay contains samples 0 through 599 exactly once.

Core operations should include `createGame`, `stepGame`, `replayRun`, `summarizeRun`, and `hashGameState`. Return structured events for pickup, deposit, build start, build failure, bridge open, capacity reached, and round finished.

Required invariants after every tick:

- Every log ID exists in exactly one of world, carried, banked, or spent collections.
- Their combined count equals the manifest's initial total.
- Score equals banked count and never decreases.
- Carried count is between zero and capacity.
- A bridge charges materials at most once.
- The player is never inside blocked terrain after movement resolution.
- Replaying the same manifest, rules version, and input samples produces the same final state hash.

## Controls and time behavior

| Device | Movement | Build |
| --- | --- | --- |
| Desktop | WASD or arrow keys; optional pointer steering after the basic scheme works | Space or E |
| Touch | Left-side virtual joystick with pointer capture | Large right-side contextual button |

Require only one build binding in instructions, while accepting both keyboard alternatives. Avoid global interception of keys while a user is typing in menus.

Practice can pause. Ranked rounds cannot pause or restart their clock. If the page becomes hidden, supply neutral input for elapsed hidden samples and let the ranked timer continue. On return, fast-forward the shared engine rather than granting additional time. If the deadline has passed, show the completed local result and submission status.

If a network request fails, the local round can finish. Retry its exact submission within the server deadline; never restart the same session's clock. A submission that expires remains a local result, not a ranked result.

All devices see the same world bounds. Scale and letterbox the square playfield; do not give desktop players a larger visible map. Keep input controls outside important paths where possible. No browser scrolling should be required to play a round.

## Screen state machine

```mermaid
stateDiagram-v2
  [*] --> Loading
  Loading --> Launch
  Loading --> RecoverableError
  Launch --> Help
  Launch --> Starting
  Launch --> Leaderboard
  Starting --> Countdown
  Starting --> RecoverableError
  Countdown --> Playing
  Playing --> ResultsLocal
  ResultsLocal --> Submitting
  ResultsLocal --> Launch
  Submitting --> ResultsVerified
  Submitting --> SubmissionRetry
  SubmissionRetry --> Submitting
  SubmissionRetry --> ResultsUnranked
  ResultsVerified --> Launch
  ResultsVerified --> Leaderboard
```

The countdown begins only after assets load and the server returns a usable ranked start time. Logged-out and archive sessions skip the ranked-session endpoint and display a practice label.

## Screen requirements

| Screen | Required content |
| --- | --- |
| Inline launch | Title, day name, small map preview, one-line twist, play button, competition status, time to next day |
| First-time help | Move, collect, bank, and spend-to-build explanation in three short illustrated steps |
| Game | Banked score, carried count and capacity, timer, contextual bridge cost, build button, sound toggle |
| Local results | Banked score, best haul, bridges built, route thumbnail, explicit pending or practice state |
| Verified results | Server-verified score, personal best, shared rank, replay button, share button, streak if available |
| Leaderboard | Today's top entries, shared ranks, pagination, own row, refresh state, previous-day result link |
| Archive | Date, challenge name, original map, final result status, practice launch, unavailable-content explanation |
| Moderator | Preview queue, approve future content, publishing status, recovery controls, audit history |

Do not show a fake top-percentile statistic or fabricate opponents. In small competitions, show rank and participant count instead of a percentile.

## Art and accessibility

Use the previously approved mockups as visual direction, not ready-to-use tilesets. Build a small licensed or original asset set: beaver movement, log, land and river tiles, lodge, bridge preview and open state, trees, rocks, and restrained particle effects.

Prioritize readable silhouettes and responsive controls over dense decoration. Use readable UI type rather than a tiny pixel font for all body text. Target 44 CSS pixel touch controls, visible keyboard focus, labels in addition to color, independent sound control, and reduced-motion behavior. Audio begins only after an interaction and is not required to understand play.

## Gameplay validation gate

Before adding progression, have at least five new players try the graybox. Initial product targets are a first deposit within five seconds on the introductory map, at least four of five understanding bank versus build without verbal coaching, and at least three choosing to retry. These are release decision targets, not existing results.

Also test bridge economics. Across the reviewed challenge set, the strongest tested strategy must not always be build immediately or never build. Heuristic route results are evidence about balance, not proof of an optimal route.
