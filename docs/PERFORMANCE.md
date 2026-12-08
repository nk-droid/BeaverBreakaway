# Performance and storage measurements

## Centred joystick and automatic 60 FPS — D-051, 2026-12-08

Released as **v0.0.11**, installed in **r/beaver_breakaway_dev** on 2026-12-08 (source `7753667`, GitHub `main`). Reopen the post to load the update. Leave explicit Performance mode **off** to test automatic 60 FPS; that saved setting otherwise deliberately forces 30 FPS. Actual Android-phone confirmation remains pending.

After v0.0.10, the operator reports improved but still slightly laggy play. The lean Canvas2D/native-resolution graphics remain. Automatic mode now attempts 60 FPS, retaining the 30 FPS fallback for sustained overload; explicit Performance mode still selects 30. This addresses the deliberately conservative 30 FPS cap as a possible source of perceived roughness without claiming the cause has been confirmed on the phones. The monitor tolerates normal capped-frame cadence on 90/144 Hz screens.

Touch steering moves to a faint bottom-centre joystick. **Double-tap to build** uses the same one-shot input flag as the previous Build button. A single tap cannot build. Gesture thresholds reject drags, long presses, stale/distant pairs and extra fingers; pause/blur/visibility/resize reset the pair. Keyboard/assistive activation remains available; Pad keeps its separate Build button. The expanded minimap, home prompt and landscape pause dialog leave the joystick usable/clear.

Pointer movement no longer reads layout or updates four style properties per event. It records direction immediately and coalesces visual knob writes per animation frame, with one layout measurement at pointer-down. A browser test dispatches 40 movement events, asserts one layout read and immediate eastward input, then checks the visual update and cancellation. The train now computes all carried-log poses in one pass along its recorded path; deterministic turned, trimmed and short-path comparisons against independent queries preserve each position/angle to 1e-7.

A twelve-log path microbenchmark reduced distance checks from 876 to 143 per query batch; 5,000 batches took 144.2 ms / 26.4 ms (median of five rounds, development Mac Node). This measures the train calculation only, not total game speed.

The final automatic-cadence run on Hearth Meadow (96 logs, eight local racers, 6× CPU throttle, 18 seconds per case) measured **59.89 FPS portrait / 59.83 FPS landscape**, with rendered-frame p95 **18.0 ms** in both. No JavaScript errors or ≥50 ms long tasks were observed in those samples; the maximum rendered-frame interval was about 49.3 ms. This is desktop Chrome evidence, not a physical Android/WebView result. Conditions and raw measurements: [2026-12-08-centred-stick.json](performance/2026-12-08-centred-stick.json).

Validation: **923 unit/integration tests, 26 property tests and 33 distinct focused browser checks**, plus the complete release check. One initial bridge test read the spent-log array as a number; the corrected assertion checks its length and passed in isolation and the final full control suite. No assertion or timeout was relaxed. Portrait/landscape screenshots were inspected for centred controls and overlay clearance.

A real local mobile route gathers logs normally, stops at a bridge marker, confirms a single tap does not build, then checks that a joystick double-tap spends exactly three logs and opens the bridge. No production inputs or Reddit writes are used by tests.

## Lean touch rendering and lobby recovery — D-050, 2026-12-08

The operator retested Reddit v0.0.9: Redmi Note 13 5G and realme C85 still lagged, and the lobby/countdown sometimes stopped progressing in the **Reddit Android app**. Those are real operator reports; no Android phone is attached to this workspace.

Released as **v0.0.10** and installed in **r/beaver_breakaway_dev** on 2026-12-08 (source commit `65abd7f`, GitHub `main`). Close the old game surface and reopen the Reddit post before the on-device retest.

The mobile path now defaults to **Canvas2D, 1x backing and 30 FPS**. Optional scenery/effect textures and scene objects are omitted at creation, ground-log shadows are omitted, terrain is painted at half linear resolution, and off-screen static props/ground logs are not drawn. The same map geometry, beaver animations/hats, logs, lodge, bridges, minimap, gameplay controls and deterministic simulation remain. Desktop keeps the detailed WebGL path. This reduces initialization/drawing demand; the Phaser library download remains unchanged.

Hearth Meadow (96 logs), system headless Chrome on the development Mac, full motion:

| Observation | Earlier full scene | Lean mobile |
| --- | ---: | ---: |
| Practice scene objects | 555 | 218 |
| Eight-player Live objects | about 669 | 333 |
| Terrain pixels | 1536×1536 (9 MiB RGBA) | 768×768 (2.25 MiB RGBA) |
| Cloud/mote/caustic/ripple/glow textures prepared | present | none |
| Character pixels for 8 racers | 40.47 MiB before D-049 | 10.12 MiB (D-049 retained) |
| Render target | uncapped before D-049, then 60/30 adaptive | 30 from the start |

Source-pixel byte counts estimate canvas/texture sizes, not measured total process/GPU memory. Culling affects rendering only; off-screen logs remain in the engine and minimap.

Lobby recovery addresses independently testable waiting paths: a transport that ignores `AbortSignal` (including a stuck response body) is bounded by an independent deadline. Final snapshot failures retry instead of starting from a stale roster; clock/resume checks reconsider entry, Leave stays available, and a game download/preparation that never completes produces a recoverable error after 20 seconds. Atlas preparation yields between poses and live slots instead of blocking all their painting in a single mount.

With eight local racers and **6× CDP CPU throttling**, an 18-second sample rendered 30.00 FPS in portrait (390×844 backing) and 29.94 FPS in landscape (844×390). Rendered-frame p95 was 34.6 / 35.0 ms respectively. Landscape included two long tasks (maximum 70 ms); no JavaScript errors occurred. These are desktop Canvas2D measurements, not Android GPU/WebView results. Raw conditions, samples and the distinction from unthrottled rAF intervals are in [2026-12-08-lean-render.json](performance/2026-12-08-lean-render.json).

Validation: **918 unit/integration tests, 26 property tests, 27 distinct focused browser checks**, plus typecheck, lint, content validation, generated-bundle checks and production build. The browser coverage includes full local/server replay agreement, 30/60/120 FPS invariance, mobile resize/controls, loading, polling/reconnect and both lobby fault cases. Touch-capability tests also cover embedded surfaces exposing no primary pointer while preserving desktop/hybrid input.

The fault-injection test stalls snapshot fetches while deliberately ignoring abort, then restores transport and confirms entry into the Canvas2D Live race. A separate test holds the Phaser download and checks that the lobby exits into a recoverable error. Physical Android/WebView performance must still be retested after installation; no desktop emulation can establish that result.

## Heavy daily mobile budgets — D-049, 2026-12-08

The operator observed lag in both Practice and Live on Redmi Note 13 5G and realme C85, while Samsung S23 FE was smooth. Those are operator observations of the previous build, not measurements of this change. No physical phone is connected to this workspace for validation.

The new regression uses the real **Hearth Meadow daily (96 logs)**, rather than the smaller training fixture (27 logs). Headless Chrome on the development Mac exercises portrait 390×844 @3x, landscape 844×390 @3x, desktop 1280×900 @2x, and eight-player Live (seven explicitly local harness bots). Full motion is enabled. Local fakes handle every API call; no Reddit writes occur.

| Check | Before | After observed locally |
| --- | --- | --- |
| Production Phaser FPS limit | 0 (unlimited) | 60; low/overloaded or manual Performance mode selects 30 |
| Character pixels, one mobile racer | 1280×1036, 5.06 MiB RGBA | 640×518, 1.26 MiB RGBA (**75% fewer**) |
| Character pixels, eight mobile racers | 40.47 MiB RGBA | 10.12 MiB RGBA (**75% fewer**) |
| Idle Practice depth-sort requests | 72 in 72 frames | 0 during the 1.2-second sample |
| Low-tier decorative animation | 53 swaying trees and 26 ripples remained active | 0 swaying trees, 0 visible ripples |
| Touch fullscreen CSS lighting layer | Active at every tier | Absent in balanced/low |
| Stable 50 FPS / severe 5 FPS input to quality monitor | 50 FPS stayed balanced; severe stalls waited for 20 frames | Both reduce quality and select 30 FPS within bounded time windows |

RGBA values count source texture pixels, **not measured GPU/process memory**. Desktop retains the detailed 2x characters. The mobile atlas keeps all 56 facings/poses, each slot's hat, origins and world-space size. This reduces memory/upload demand without changing collision footprints.

Regression coverage checks the real cap under synthetic 60/90/120/144 Hz timestamps, persisted Performance mode, full-viewport touch layout, low-tier effects, zero redundant idle sorting, same-tick facade reuse and rollback invalidation. Existing camera tests compare full autopilot transcripts/results across adaptive resolution and orientation changes. G13 compares the same scripted round at 30/60/120 FPS; Live tests compare both clients with the authoritative local server result, including bumps, guests, polling and reconnects.

Reproduce after `npm run build`:

```sh
node --experimental-strip-types --no-warnings=ExperimentalWarning --test tests/browser/client-performance.test.ts
node --experimental-strip-types --no-warnings=ExperimentalWarning --test tests/browser/client-game-round.test.ts tests/browser/client-camera.test.ts tests/browser/client-live.test.ts tests/browser/client-shell.test.ts
```

Validation completed: **916 unit/integration tests, 26 property tests and 31 distinct focused browser checks**, plus typecheck, lint and build. The first combined browser run had one timeout waiting for a polling race to enter LivePlaying; the unchanged test then passed alone and again in the guest-race → polling sequence. No timeout or assertion was relaxed. Raw budget observations, conditions and this test note are in [2026-12-08-mobile-budget.json](performance/2026-12-08-mobile-budget.json). Released as **Reddit v0.0.9**, installed in **r/beaver_breakaway_dev** on 2026-12-08. The tested code is commit `e1e093f` on GitHub `main`. Physical-phone validation below remains pending.

The remaining acceptance check is an on-device Reddit playtest after deployment: repeat the same daily in Practice and Live on the Redmi, realme and Samsung; use the same Reddit app/browser and normal display setting, compare Automatic and Performance mode, and play several rounds to expose thermal effects. A trace/FPS sample from an affected phone is needed before claiming a device-specific smoothness result. Desktop CPU throttling does not emulate mobile GPU/driver/compositor limits.

## Mobile frame pacing and live corrections — D-048

A second investigation found a presentation issue independent of raw frame rate: the live renderer retained a position from before a correction, or estimated the previous tick from an entire catch-up frame. It now interpolates the actual final two simulation ticks for every beaver after both rollback and catch-up. Tests compare that pair to a fresh engine replay.

Both renderers use real animation deltas. A shared backing surface starts touch devices at 1.5× DPR / 1.2 MP, keeps smooth sprite filtering, and disables WebGL MSAA on touch. Two sustained slow frame windows lower resolution and decorative effects; quality stays consistent for the rest of the round. The map's CSS size, camera centre and input targets do not change. Ring geometry is cached instead of rebuilding 22 arcs every frame.

Before/after runs sampled actual `requestAnimationFrame` intervals in eight-player local races:

| Device emulation | CPU slowdown | Backing pixels before → after | rAF p95 before → after | Renderer JS p95 before → after |
| --- | ---: | --- | --- | --- |
| Desktop 1440×900 @2× | 2× | 1414×1414 → unchanged | 16.8 → 16.7 ms | 1.3 → 1.9 ms |
| Phone 390×844 @3× | 6× | 780×1688 → 585×1266 (**44% fewer**) | 16.7 → 16.7 ms | 3.6 → 3.2 ms |
| Phone landscape 844×390 @3× | 6× | 1688×780 → 1266×585 (**44% fewer**) | 16.7 → 16.7 ms | 3.7 → 3.2 ms |
| Tablet 768×1024 @2× | 4× | 1224×1632 → 948×1264 (**40% fewer**) | 16.7 → 16.7 ms | 2.4 → 2.3 ms |

No JavaScript errors occurred. Both builds were near 60 FPS on the development Mac; that does not reproduce every physical phone's GPU or Reddit latency. The candidate desktop sample overlapped the check command and shows higher renderer CPU time; no desktop speedup is claimed. The adaptive fallback and corrected interpolation are covered separately by unit/browser regression tests. Full measurements and conditions: [2026-12-08-render.json](performance/2026-12-08-render.json).


## Live rendering update — 2026-12-08 (D-047)

The client formerly requested up to 3× DPR without a pixel budget and requested a low-power GPU. Both solo and live renderers now cap the backing canvas at **2 million pixels / 2× DPR**, use the high-performance GPU preference, and compare integer backing sizes to avoid fractional-DPR resize loops. CSS map dimensions are independent of this limit.

Input confirmations that match the engine's repeat-previous prediction now advance confirmation without rolling back. Changed direction, build pulses and authoritative corrections still replay. Regression tests cover delayed eight-player held inputs (zero redundant rollbacks), a late turn through an already-confirmed input, and final hashes against the server replay.

Headless Chrome on the development Mac, WebGL, **8 players (7 local harness bots)**, full motion, CDP 4× CPU throttle:

| Probe | Desktop 1710×1000 @2× | Phone emulation 390×844 @3× |
| --- | ---: | ---: |
| Backing canvas | 1414×1414 | 780×1688 |
| Scene drawing JS p95 | 1.1 ms | 1.3 ms |
| Live runtime JS p95 | 0.6 ms | 0.7 ms |
| Simulation JS p95 | 0.3 ms | 0.3 ms |
| Frames sampled | 973 | 950 |
| JavaScript errors | 0 | 0 |

These are CPU measurements from wrappers around `RiverScene.draw`, `LiveRuntime.frame` and `LiveSimulation.advanceTo`; GPU presentation and real Reddit network/device latency need an on-device play check. The older measurements below describe their original solo build.

Observed results for ACCEPTANCE "Performance and storage targets". Targets are listed beside results, never in place of them. Reproduce with `npm run build && node --experimental-strip-types scripts/measure-performance.ts`.

Measured 2026-12-03 on the development MacBook (Apple Silicon, Node 25.8.1), commit range at the end of wave 3; the rendering row and client bundle re-measured on 2026-12-04 with the follow camera and mini-map (D-039). **Not yet measured on real devices or the real Devvit runtime**; those rows say so.

| Measure | Target | Observed | How |
| --- | --- | --- | --- |
| Server replay verification p95 | below 200 ms on the worst launch fixtures | **1.28 ms** worst p95 (0.36–0.60 ms medians) | `verifyTranscript` (replay all 1,800 ticks, per-tick invariants, bounds) on the busiest autopilot route of each of the seven launch dailies, 200 runs each |
| Input transcript | 600 samples, at most 48 KB | **26.2 KB** JSON submission | the same routes |
| Submit request (validate, replay, accept transaction) | p95 below 1 s, excluding platform cold start | **1.86 ms** p95 over 100 players | Hono app on the in-memory Redis fake. Real Devvit Redis round trips will dominate; pending platform test |
| Storage per player-day | comfortably below the unpublished quota | **about 1.9 KB** (run record, best, profile, indexes; sorted sets excluded) | 100 accepted players on one day |
| Production writes during gameplay | start and submit only | **start and submit only** (no writes per frame) | by design; the client holds the transcript |
| Feed card (inline) load | under 3 s cold on the representative mobile connection | **about 2–3 KB gzip** of JS and CSS plus HTML, no Phaser | `dist/client` sizes below; real-device timing pending |
| Game view load | under 3 s cold | **3.4 KB gzip `game.html`** paints the valley and loading card before any script. Launch then waits for bootstrap plus at most 750 ms for the game chunk and texture pre-paint (D-041). Phaser (about 346 KB gzip) and about 46 KB gzip of game and shell download in parallel with bootstrap. Texture pre-paint takes **about 38 ms** (152 ms at 4× CPU throttle) | sizes below; real-device timing pending |
| Rendering | 60 FPS target, stable 30 FPS on the low-end device | Simulation results proven identical at 30/60/120 FPS (G13 browser test). With the zoomed follow camera and mini-map (D-039), an autopilot round at 390 × 844 @3× holds **60 FPS with no frame over 37 ms** at 4× and 6× CPU throttle; the scene's per-frame JS (simulation step, drawing, camera, mini-map) is **0.65 ms mean, 1.2 ms p95** at 4× (0.47 / 1.1 ms before the camera), 0.74 / 1.5 ms at 6×. Mini-map marker repaints, only when a log or bridge changes, take **about 0.3 ms** at 6×; its ≤ 15 Hz beaver and view-box redraw well under 0.1 ms. **Frame rate on devices pending** | headless Chrome on the development MacBook, CDP CPU throttling, a probe wrapping the scene's update for 20 s (not part of `measure-performance.ts`); needs real phones |

## Client bundle (gzip)

| Chunk | Gzip | Loaded by |
| --- | ---: | --- |
| `default.js` + `default.css` | 1.5 KB + 0.9 KB | inline feed card |
| `game.html` | 3.4 KB | expanded view (inline valley art and loading card; no inline script or styles) |
| `game.js`, `game2.js`, `storage.js`, CSS | about 48 KB + 9.6 KB CSS (the follow camera, mini-map and home pin add 5.9 KB, almost all in the lazy game chunk `game2.js`, plus 0.3 KB CSS) | expanded view |
| `phaser.js` | 345.6 KB | expanded view: fetched as soon as the game view opens, in parallel with bootstrap (separate chunk, cacheable) |
| `panel.js` + `panel.css` | 8.3 KB + 1.7 KB | moderators only (lazy) |

Server bundle: 276 KB gzip (it includes the seven bundled draft manifests, about 44 KB raw).
