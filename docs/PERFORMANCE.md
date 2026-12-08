# Performance and storage measurements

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
