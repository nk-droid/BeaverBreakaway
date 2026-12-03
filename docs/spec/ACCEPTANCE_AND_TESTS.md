# Beaver Breakaway acceptance and test specification

## Test strategy

Use unit tests for pure rules, property-based tests for resource and state invariants, integration tests for Redis and Reddit adapter behavior, and browser tests for the actual client. Add a real Devvit playtest report for platform integration. A passing local build cannot substitute for Reddit tests.

Inject the server clock and provide deterministic fixtures. Never add a public date override, fake-user field, or moderator-bypass flag to production player endpoints.

All initial numerical budgets and playtest thresholds below are release targets. Record observed results separately; do not replace measurements with target values.

## Engine cases

| ID | Scenario | Expected result |
| --- | --- | --- |
| G01 | Move on land and into blocked water from different directions | Legal integer positions; no tunneling or diagonal bypass |
| G02 | Two logs qualify on the same tick with one capacity slot | Stable ID order chooses exactly one |
| G03 | Player stays beside a collected log's old position | No duplicate pickup |
| G04 | Carry capacity is reached | Extra logs remain available; HUD shows full state |
| G05 | Deposit a nonempty train and remain inside the lodge | One deposit; no repeated score or reward |
| G06 | Press build too far away or without materials | No spending; explicit failure event |
| G07 | Start a valid bridge with five logs at cost three | Two carried, three spent, no immediate construction points |
| G08 | Hold or repeat build input during construction | Materials charged once; duration follows exact rules |
| G09 | Complete construction and cross its cells | Only that bridge becomes walkable |
| G10 | Round ends during construction | Materials remain spent; incomplete bridge awards no benefit |
| G11 | Deposit on the last legal tick and one tick too late | First counts; later actions cannot change result |
| G12 | Replay the same inputs in Node and browser | Identical summaries and final state hashes |
| G13 | Render at 30, 60, and 120 FPS | Same simulation result for the same sampled inputs |
| G14 | Long neutral intervals or hidden-page periods | Clock continues; no extra ranked time |
| G15 | Random valid control sequences | Resource conservation, score bounds, inventory bounds, and bridge invariants always hold |

Maintain golden replay fixtures for basic banking, each bridge path, insufficient resources, full capacity, final-tick deposit, and construction at timeout. Store expected rules version and content hash with every fixture.

## Daily challenge cases

| ID | Scenario | Expected result |
| --- | --- | --- |
| D01 | Same frozen challenge loaded on several devices | Identical map, entities, costs, and rules |
| D02 | Generator code changes after a day is published | Old materialized manifest remains unchanged |
| D03 | Draft edited after validation or approval | Approval no longer applies to the new hash |
| D04 | Missing anchors, duplicate IDs, overlapping bank/build zones, or invalid coordinates | Import fails with useful field-level errors |
| D05 | All starting resources require an unaffordable first bridge | Content validator rejects the softlock |
| D06 | Yesterday's post opened today | Yesterday's map and practice label; never today's ranked map |
| D07 | Approved queue exhausted | No invented replacement challenge; ranked unavailable state and moderator warning |
| D08 | Unsupported rules version in an old archive entry | Honest unavailable-playback state, retained metadata, no silent substitution |
| D09 | Day is voided after a fairness defect | New ranked starts stop; results explain the void state |

Review the first seven days as a set. At least three should favor noticeably different tested routes or investment timing. Do not count scenery-only changes as new strategic content.

## Ranked API and identity cases

| ID | Scenario | Expected result |
| --- | --- | --- |
| R01 | Logged-out visitor opens or plays | Core practice works; ranked start requires sign-in |
| R02 | Request submits another person's user ID | Ignore or reject it; trusted identity governs |
| R03 | User submits another user's run ID | No receipt or score leakage; ownership rejection |
| R04 | Two tabs request starts concurrently | At most one active ranked session |
| R05 | Score, duration, hash, or rules is forged | Payload or replay rejected; ranking unchanged |
| R06 | Transcript has missing samples, invalid values, duplicate samples, or excessive bytes | Rejected before expensive replay |
| R07 | Submit before scheduled 60 seconds elapse | Too-early response; server does not shorten the round |
| R08 | Replay reaches an impossible pickup or build | Derived simulation result differs or request is invalid; claimed score is never accepted |
| R09 | Same submission retries after response loss | Same stored receipt; no second completion or streak increment |
| R10 | Same run ID retries with different input bytes | Submission conflict |
| R11 | Verification lease is interrupted | Timely same-hash request can recover within processing deadline |
| R12 | Storage write fails after local game ends | Pending/error UI, not verified success |
| R13 | Run abandoned then submitted | Rejected and no ranking update |
| R14 | Local guest score exists when user logs in | It remains practice; no unverified promotion into ranked results |
| R15 | Sharing payload or URL includes a forged score | No effect on server receipt or ranking |

## Concurrency and leaderboard cases

| ID | Scenario | Expected result |
| --- | --- | --- |
| L01 | Accept scores 12 then 8 for the same player/day | Best remains 12 |
| L02 | Concurrent improvements of 14 and 19 arrive | Best ends at 19; histogram and sorted set agree |
| L03 | Duplicate acceptance requests race | Exactly one state transition and completion effect |
| L04 | Scores are 27, 27, and 24 | Display ranks 1, 1, and 3 |
| L05 | User already has zero and submits zero again | No duplicate participant or streak day |
| L06 | Moderator excludes and later restores a player/day | Ranking, best record, and score buckets update consistently |
| L07 | Name lookup fails or account disappears | Neutral display name; no exposed raw identity |
| L08 | Concurrent users update different best records | No unnecessary shared watched-key contention |
| L09 | Page of tied scores spans pagination | Shared ranks remain correct across pages |
| L10 | Retention deadline passes after repeated updates | Original absolute expiry still applies |

Check invariant reports comparing best records, ranking members, histogram counts, participant total, and any community aggregate. Run them against concurrent integration fixtures.

## Midnight cases

Use a fake server clock and test boundaries to the millisecond.

- A start assigned before the close remains old-day ranked even if it finishes afterward.
- A request whose assigned start is at or after close cannot start old-day ranked play.
- A session finishing at time `finishAt` can first submit from that time through its exact `submitBy` boundary according to one documented inclusive/exclusive policy. Use inclusive finish and inclusive submit-by in the launch implementation.
- A late old-day completion cannot overwrite the new day's best or reduce a streak already extended by the new day.
- A submission first received after its deadline is rejected even if the client claims an earlier time.
- Timely submissions may finish bounded verification before finalization; no indefinite in-flight lease can extend ranking changes.
- Delayed finalizer or scheduler execution does not extend start or submission windows.
- After `closesAt + 120 seconds`, archived standings are final except explicit moderator exclusions, restores, or a visible void decision.

## Publishing and recovery cases

| ID | Scenario | Expected result |
| --- | --- | --- |
| P01 | Daily cron, watchdog, and moderator ensure race | One publication owner; others return or wait |
| P02 | Confirmed create succeeds and record persists | One canonical post with correct immutable reference |
| P03 | Validation fails before Reddit create | No external write |
| P04 | Reddit creates the post but its response is lost | Reconcile-required state; no immediate second create |
| P05 | Create returns an ID, then Redis fails | Read-only reconciliation adopts the existing post |
| P06 | Lease expires while original request is uncertain | New owner reconciles instead of blindly reposting |
| P07 | Two matching posts are discovered | Deterministic canonical record, duplicate warning, no automatic deletion |
| P08 | Existing post is not visible in a bounded listing | Remain uncertain; do not infer definite nonexistence |
| P09 | Canonical post removed by a moderator | Mark unavailable; do not automatically recreate |
| P10 | App upgrade or repeated install trigger runs | Settings and records preserved; initialization is idempotent |
| P11 | Queue has no approved content | No fabricated ranked map or misleading daily post |
| P12 | Cleanup job times out halfway | Resume from bounded progress without deleting live records |

Use adapter fakes that distinguish definitely-failed, definitely-succeeded, and unknown external outcomes. A generic rejected promise is not sufficient to test publishing recovery.

## Client and accessibility cases

- Desktop keyboard, touch joystick, and build-button input generate the same contract shape.
- A 288-pixel-wide inline preview remains legible; gameplay opens in an appropriate expanded view.
- Full gameplay fits representative portrait mobile, landscape mobile, and desktop viewports without internal page scrolling.
- Resize or orientation change does not restart the run, change the visible world bounds, or alter input coordinates incorrectly.
- Asset failure, bootstrap failure, unavailable challenge, expired session, and rejected score have distinct recoverable UI states.
- Sound defaults and reduced motion respect user settings; gameplay remains understandable without sound or color alone.
- Results show local, submitting, verified, practice, expired, or void status accurately.
- A native share action follows a user gesture. No automatic comments, subscriptions, or account actions occur.
- Keyboard focus, readable text, non-color bridge indicators, and usable touch targets work in manual checks.

## Real platform smoke tests

Record the app version, SDK versions, test subreddit, UTC timestamps, and observed results for:

1. App upload and a real playable custom post.
2. Inline launch and expanded game on Reddit desktop and at least one real mobile client.
3. Authenticated and logged-out bootstrap behavior.
4. Real Redis reads, writes, transactions, TTLs, sorted sets, and bounded concurrent score updates.
5. An accelerated test schedule followed by restoration of the production schedule.
6. Moderator authorization for a permitted and a non-permitted user.
7. The full start, finish, verify, rank, share, and retry flow.
8. A scheduled or explicitly simulated daily rollover through the actual services.

Do not create public posts, remove posts, or run a recurring test schedule in a production subreddit as an incidental automated test.

## Performance and storage targets

| Measure | Initial target |
| --- | --- |
| Cold usable launch | Under three seconds on the selected representative mobile connection |
| Rendering | Aim for 60 FPS; stable 30 FPS on the lower-end test device |
| Input transcript | 600 samples and at most 48 KB |
| Server replay | Target p95 below 200 milliseconds on measured worst launch fixtures |
| Player API request | Target p95 below one second excluding platform cold-start variability |
| Verification plus persistence | Hard bounded completion inside the configured processing window |
| Production writes during gameplay | None per frame; start and submit only, plus bounded read UI refreshes |
| Unpublished storage | Keep measured fixtures and records comfortably below the platform's lower unpublished quota |

Track aggregate starts, valid finishes, accepted submissions, replay attempts, build choices, first-deposit timing, failed submissions, job successes, and queue depth. Do not treat these metrics as permission to collect unnecessary personal data.

## Release checklist

- [ ] Graybox playtest targets reviewed with observed results.
- [ ] Shared engine fixtures pass in Node and browser.
- [ ] At least one strategic bridge decision is visible and understandable without explanation.
- [ ] Every released daily map is validated and approved at its current hash.
- [ ] Real Reddit post, mobile play, and ranked scores work end to end.
- [ ] Daily and watchdog jobs are configured once, UTC behavior confirmed, and manual fallback tested.
- [ ] Midnight, duplicate request, uncertain post creation, and transaction-race suites pass.
- [ ] Tied ranks, old-post practice, streaks, exclusions, and user data deletion behave correctly.
- [ ] No credential, private dataset, unlicensed asset, or fake player activity is included.
- [ ] Privacy, controls, failure messages, and moderator recovery documentation are available.
- [ ] The app listing and demo post point at the intended working version.
- [ ] Event submission uses the applicable organizer requirements rather than an assumed app-review publishing step.

Stop release if scores can be forged through client totals, jobs can blindly repost after uncertainty, moderator actions lack server checks, or gameplay rules differ between client and verifier. Cut optional scope instead of bypassing those gates.
