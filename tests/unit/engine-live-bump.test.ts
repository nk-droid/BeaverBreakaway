/**
 * Bumps (C7 step 3): overlapping boxes outside the lodge's safe radius
 * knock up to 3 logs off the back of each carrying beaver's train. The
 * logs land on legal tile centres at least a tile from the contact point
 * and outside the safe radius, locked for 9 ticks; both beavers wait 30
 * ticks before bumping again. Landings below are derived by hand from the
 * fixed offset table: log k of a bump on tick t aims at
 * contact + SCATTER_OFFSETS[(t + k) % 8] and takes the nearest legal centre.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveEvent, LiveGame } from '../../src/shared/contracts/live.ts';
import { LIVE_RULES } from '../../src/shared/contracts/live.ts';
import { Compass } from '../../src/shared/contracts/rules.ts';
import { checkLiveInvariants, cloneLiveGame, createLiveGame, stepLiveGame } from '../../src/shared/game/live/index.ts';
import { Script, at, center, log, makeManifest } from '../fixtures/replays/support.ts';
import { liveAdvance, liveAdvanceTo, liveOfType, type SlotFrames } from '../fixtures/replays-live/support.ts';

// Slot 0 spawns at (10752, 10752) with logs a-1..a-5; slot 1 at (11776, 10752) with b-1, b-2.
const arena = (lodge = center(2, 2)) =>
  makeManifest({
    start: center(10, 10),
    lodge,
    logs: [
      ...['a-1', 'a-2', 'a-3', 'a-4', 'a-5'].map((id) => log(id, center(10, 10))),
      ...['b-1', 'b-2'].map((id) => log(id, center(11, 10))),
    ],
  });

/** Slot 0 walks east into slot 1 (overlap from tick 3) and stays; slot 1 waits. */
const headOn = (victim = new Script().done()): SlotFrames[] => [new Script().move(Compass.E, 2).done(), victim];

/** Plays with invariants checked against the previous state on every tick. */
const playChecked = (game: LiveGame, frames: readonly SlotFrames[], ticks: number): LiveEvent[] => {
  const events: LiveEvent[] = [];
  for (let i = 0; i < ticks && !game.state.finished; i += 1) {
    const before = cloneLiveGame(game).state;
    events.push(...liveAdvance(game, frames, 1));
    assert.deepEqual(checkLiveInvariants(game, before), [], `tick ${before.tick}`);
  }
  return events;
};

const assertLegalLandings = (game: LiveGame, events: readonly LiveEvent[]): void => {
  const bumps = liveOfType(events, 'bump');
  const lodge = game.manifest.lodge;
  const seen = new Set<string>();
  for (const scatter of liveOfType(events, 'scatter')) {
    const bump = bumps.filter((b) => b.tick === scatter.tick)[0]!;
    for (const { id, x, y } of scatter.logs) {
      assert.equal((x - 512) % 1024, 0, `${id} on a tile centre`);
      assert.equal((y - 512) % 1024, 0, `${id} on a tile centre`);
      assert.equal(game.blocked[Math.floor(y / 1024) * 24 + Math.floor(x / 1024)], 0, `${id} on walkable ground`);
      assert.ok((x - bump.x) ** 2 + (y - bump.y) ** 2 >= LIVE_RULES.scatterMinDistance ** 2, `${id} a tile from contact`);
      assert.ok((x - lodge.positionX) ** 2 + (y - lodge.positionY) ** 2 > LIVE_RULES.lodgeSafeRadius ** 2, `${id} off the lodge`);
      const key = `${scatter.tick}:${x},${y}`;
      assert.ok(!seen.has(key), `${id} has its own spot`);
      seen.add(key);
    }
  }
};

describe('a bump scatters logs from each carrying beaver', () => {
  it('drops up to 3 from the back of each train onto the expected legal spots', () => {
    const game = createLiveGame(arena(), 2);
    const events = playChecked(game, headOn(), 4);
    assert.deepEqual(
      events.filter((event) => event.type === 'bump' || event.type === 'scatter'),
      [
        { type: 'bump', tick: 3, slots: [0, 1], x: 11520, y: 10752 },
        {
          type: 'scatter',
          tick: 3,
          slot: 0,
          logs: [
            { id: 'a-5', x: 11776, y: 8704 }, // aims (11520, 9216): a tie, the lower tile index wins
            { id: 'a-4', x: 12800, y: 11776 },
            { id: 'a-3', x: 10752, y: 9728 },
          ],
        },
        {
          type: 'scatter',
          tick: 3,
          slot: 1,
          logs: [
            { id: 'b-2', x: 12800, y: 9728 },
            { id: 'b-1', x: 10752, y: 11776 },
          ],
        },
      ]
    );
    const [a, b] = game.state.beavers;
    assert.deepEqual(a!.carried, ['a-1', 'a-2']);
    assert.deepEqual(b!.carried, []);
    assert.deepEqual([a!.metrics.bumps, a!.metrics.logsLost, b!.metrics.bumps, b!.metrics.logsLost], [1, 3, 1, 2]);
    assert.ok(game.state.worldLogs.every((l) => l.lockedUntil === 3 + LIVE_RULES.scatterLockTicks));
    assertLegalLandings(game, events);
  });

  it('waits out the 30-tick cooldown while the boxes keep overlapping', () => {
    const game = createLiveGame(arena(), 2);
    const events = playChecked(game, headOn(), 130);
    assert.deepEqual(liveOfType(events, 'bump').map((bump) => bump.tick), [3, 33, 63, 93, 123]);
    // The second bump takes the last two logs; later bumps have nothing to scatter.
    assert.deepEqual(
      liveOfType(events, 'scatter').map((scatter) => [scatter.tick, scatter.slot, scatter.logs.map((l) => l.id)]),
      [
        [3, 0, ['a-5', 'a-4', 'a-3']],
        [3, 1, ['b-2', 'b-1']],
        [33, 0, ['a-2', 'a-1']],
      ]
    );
    // Set to 30 on tick 123, then one less at the end of ticks 123..129.
    assert.deepEqual(game.state.beavers.map((beaver) => beaver.bumpCooldown), [23, 23]);
    assertLegalLandings(game, events);
  });

  it('bumps beavers with empty trains without scattering anything', () => {
    const game = createLiveGame(makeManifest({ start: center(10, 10), lodge: center(2, 2) }), 2);
    const events = playChecked(game, headOn(), 10);
    assert.deepEqual(liveOfType(events, 'bump').map((bump) => bump.tick), [3]);
    assert.deepEqual(liveOfType(events, 'scatter'), []);
  });

  it('never bumps while either beaver is within the lodge safe radius', () => {
    // Slot 1 stands exactly 2,048 from the lodge: inside (inclusive check).
    const game = createLiveGame(arena(center(11, 12)), 2);
    const events = playChecked(game, headOn(), 120);
    assert.deepEqual(liveOfType(events, 'bump'), []);
    assert.deepEqual(game.state.beavers.map((beaver) => beaver.carried.length), [5, 2]);
  });

  it('keeps scattered logs off blocked tiles and out of the safe radius', () => {
    // Water on (11, 8) and (11, 9), where the first log would aim, and a lodge
    // 2,548 south of the contact, whose safe radius covers the second log's aim.
    const rows = ['', '', '', '', '', '', '', '', '...........~', '...........~'];
    const game = createLiveGame(
      makeManifest({
        rows,
        start: center(10, 10),
        lodge: at(11520, 13300),
        logs: [
          ...['a-1', 'a-2', 'a-3', 'a-4', 'a-5'].map((id) => log(id, center(10, 10))),
          ...['b-1', 'b-2'].map((id) => log(id, center(11, 10))),
        ],
      }),
      2
    );
    const events = playChecked(game, headOn(), 20);
    assert.deepEqual(liveOfType(events, 'bump').map((bump) => [bump.tick, bump.x, bump.y]), [[3, 11520, 10752]]);
    const landed = liveOfType(events, 'scatter').flatMap((scatter) => scatter.logs);
    assert.equal(landed.length, 5);
    assert.ok(!landed.some((l) => l.x === 11776 && (l.y === 8704 || l.y === 9728)), 'not on the water');
    assert.ok(!landed.some((l) => l.x === 12800 && l.y === 11776), 'not inside the safe radius');
    assertLegalLandings(game, events);
  });
});

describe('the bump victim cannot re-grab instantly', () => {
  it('reaches its scattered log on tick 11 but can only take it on tick 12', () => {
    // Slot 1 waits two samples, then heads north-east straight at b-2 (12800, 9728).
    const victim = new Script().idle(2).move(Compass.NE, 4).done();
    const game = createLiveGame(arena(), 2);
    const frames = headOn(victim);
    const early = liveAdvanceTo(game, frames, 12);
    assert.deepEqual(liveOfType(early, 'pickup').filter((p) => p.logId === 'b-2' && p.tick > 3), []);
    const b = game.state.beavers[1]!;
    assert.ok((b.playerX - 12800) ** 2 + (b.playerY - 9728) ** 2 <= 717 ** 2, 'in reach on tick 11');
    assert.equal(game.state.worldLogs.find((l) => l.id === 'b-2')?.lockedUntil, 12);
    assert.deepEqual(stepLiveGame(game, [null, frames[1]![4]!]), [
      { type: 'pickup', tick: 12, slot: 1, logId: 'b-2', carried: 1 },
    ]);
  });

  it('locks scattered logs against every beaver, not only the victim', () => {
    const game = createLiveGame(arena(), 2);
    liveAdvanceTo(game, headOn(), 4);
    // Teleporting slot 0 onto a scattered log (a test-only edit) still cannot collect it while locked.
    const target = game.state.worldLogs.find((l) => l.id === 'a-3')!;
    const copy = cloneLiveGame(game);
    copy.state.beavers[0]!.playerX = target.x;
    copy.state.beavers[0]!.playerY = target.y;
    const locked = liveAdvanceTo(copy, [new Script().done(), new Script().done()], 12);
    assert.deepEqual(liveOfType(locked, 'pickup'), []);
    assert.deepEqual(liveOfType(liveAdvance(copy, [new Script().done(), new Script().done()], 1), 'pickup'), [
      { type: 'pickup', tick: 12, slot: 0, logId: 'a-3', carried: 3 },
    ]);
  });
});
