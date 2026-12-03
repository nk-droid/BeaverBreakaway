# Agent instructions

Beaver Breakaway is a Devvit Web game: Phaser renders, a shared deterministic TypeScript engine decides, a Hono server verifies replays and stores scores in Devvit Redis.

Before editing:

1. Read `docs/spec/README.md`, the spec files your task touches, and `docs/DECISIONS.md`.
2. Use the frozen contracts in `src/shared/contracts/` (version C1). Do not redefine their types, constants, error codes, Redis keys or timing rules. If you need a change, stop and propose it to the coordinator with the reason; it lands as a decision-log entry with updated schemas and fixtures.
3. Edit only your work order's write scope (see `docs/spec/AGENT_WORK_ORDERS.md` and your assignment). Do not edit `package.json`, `devvit.json`, `src/server/app.ts`, root configs or another work order's files.

Rules that must never be broken:

- `src/shared/**` imports no Phaser, DOM, Devvit SDK, Node, network or clock (lint enforces this).
- The server never trusts a submitted user ID, score, role, date or flag. It replays the 600 input samples with the shared engine.
- No real Reddit writes from tests. Tests use `src/server/platform/fakes.ts` and `memory.ts`.
- No `devvit upload`, `playtest`, `publish` or login from a work order. Real-platform actions belong to the coordinator.

Before reporting done: `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:property` and `npm run build` pass. Report the files you changed, the tests you added and ran, and any unresolved contract issue.
