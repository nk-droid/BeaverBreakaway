/**
 * Builds content/fixtures/m0-fixture.json, the frozen M0 contract fixture.
 *
 *   node --experimental-strip-types scripts/build-m0-fixture.ts
 *
 * A 24x24 "Shortcut" map: a river splits the west (lodge) from a dense east
 * grove. A 3-log bridge saves a long walk around the river's south end.
 * Engine golden fixtures and contract tests load this file; regenerate only
 * with a decision-log entry, because its hash is referenced by fixtures.
 */
import { writeFileSync } from 'node:fs';
import { parseManifest, withContentHash, type ManifestBody } from '../src/shared/contracts/manifest.ts';
import { RULES_V1, Tile } from '../src/shared/contracts/rules.ts';
import { dayWindow, isoOf } from '../src/shared/contracts/time.ts';

const N = 24;
const SIZE = 1024;
const tiles = new Array<number>(N * N).fill(Tile.GRASS);
const at = (x: number, y: number): number => y * N + x;
const set = (x: number, y: number, tile: number): void => {
  tiles[at(x, y)] = tile;
};

// Tree border, river columns 11-12 from the top edge down to row 17.
for (let i = 0; i < N; i += 1) {
  set(i, 0, Tile.TREE);
  set(i, N - 1, Tile.TREE);
  set(0, i, Tile.TREE);
  set(N - 1, i, Tile.TREE);
}
for (let y = 0; y <= 17; y += 1) {
  set(11, y, Tile.WATER);
  set(12, y, Tile.WATER);
}
// A worn path from the lodge to the bridge anchor, and some scenery.
for (let x = 6; x <= 10; x += 1) set(x, 8, Tile.PATH);
for (const [x, y] of [[3, 19], [4, 19], [8, 12], [18, 13], [19, 13], [15, 16], [20, 3]] as const) {
  set(x, y, Tile.ROCK);
}
for (const [x, y] of [[2, 2], [9, 2], [14, 11], [21, 15], [6, 21], [16, 21]] as const) {
  set(x, y, Tile.TREE);
}

const center = (x: number, y: number): { positionX: number; positionY: number } => ({
  positionX: x * SIZE + SIZE / 2,
  positionY: y * SIZE + SIZE / 2,
});

const logTiles: [number, number][] = [
  // West: a few near home.
  [3, 4], [5, 3], [7, 4], [4, 6], [8, 5],
  [2, 14], [4, 15], [6, 14], [8, 16],
  // East grove across the bridge: dense.
  [15, 4], [16, 5], [17, 4], [18, 6], [16, 7], [19, 5], [15, 8], [17, 9],
  [20, 8], [18, 10], [16, 10], [19, 11], [21, 7],
  // Far south-east, reachable by the long way round.
  [17, 19], [19, 20], [20, 18], [18, 21], [21, 20],
];
const logs = logTiles.map(([x, y], i) => ({ id: `log-${String(i + 1).padStart(2, '0')}`, ...center(x, y) }));

const day = '2026-12-04';
const window = dayWindow(day);
const body: ManifestBody = {
  schemaVersion: 1,
  challengeId: 'bb-fixture-m0',
  dailyNumber: 1,
  dayKey: day,
  title: 'The Shortcut',
  description: 'A three-log bridge cuts the walk to the east grove in half. Is it worth it?',
  templateId: 'shortcut',
  templateVersion: 1,
  generatorVersion: 'fixture-1',
  rulesVersion: RULES_V1,
  seed: 1,
  opensAt: isoOf(window.opensAt),
  closesAt: isoOf(window.closesAt),
  durationTicks: 1800,
  world: { widthTiles: 24, heightTiles: 24, tileSizeUnits: 1024, tiles },
  playerStart: center(5, 11),
  lodge: { ...center(5, 9), bankRadius: 1126 },
  logs,
  bridges: [
    {
      id: 'bridge-mid',
      cost: 3,
      cells: [at(11, 8), at(12, 8)],
      anchors: [center(10, 8), center(13, 8)],
    },
  ],
};

const manifest = withContentHash(body);
const check = parseManifest(JSON.parse(JSON.stringify(manifest)));
if (!check.ok) {
  console.error(check.errors);
  process.exit(1);
}
writeFileSync(
  new URL('../content/fixtures/m0-fixture.json', import.meta.url),
  `${JSON.stringify(manifest, null, 2)}\n`
);
console.log(`m0 fixture ${manifest.contentHash} (${logs.length} logs)`);
