import { ID_PATTERN, type FieldError, type ParseResult } from '../contracts/manifest.ts';
import { RULES, Tile, isRulesVersion, type RulesVersion, type TileId } from '../contracts/rules.ts';

/**
 * Challenge templates: the human-authored source of a daily map.
 *
 * A template is a JSON file in content/templates/. Its `map` is 24 rows of
 * 24 characters, read west to east and north to south (row 0 is the top of
 * the screen). Each character is one tile; entity characters also say what
 * terrain lies underneath:
 *
 *   .  grass            :  path (walkable)      ~  water
 *   T  tree             #  rock
 *   A B C  bridge cells (water until that bridge opens; see `bridges`)
 *   o  one log on grass  2 3 4  a pile of that many logs on grass
 *   @  player start on path      H  lodge on path
 *
 * A bridge's cells are every tile carrying its marker. They must form one
 * straight horizontal or vertical run; its anchors are the two tiles just
 * beyond the ends of that run. The materializer turns a template into a
 * full DailyManifest; the template itself never ships to players.
 */

export const TEMPLATE_FAMILIES = [
  'the-shortcut',
  'fork-in-the-river',
  'close-to-home',
  'the-far-grove',
  'long-way-round',
] as const;
export type TemplateFamily = (typeof TEMPLATE_FAMILIES)[number];

export const BRIDGE_MARKERS = ['A', 'B', 'C'] as const;
export type BridgeMarker = (typeof BRIDGE_MARKERS)[number];

export type TemplateBridge = { marker: BridgeMarker; id: string; cost: number };

export type ChallengeTemplate = {
  templateId: string;
  templateVersion: number;
  family: TemplateFamily;
  title: string;
  /** The one-line strategic twist shown to players (at most 160 characters). */
  description: string;
  /** Reviewer note on the intended trade-off; never copied into a manifest. */
  intent: string;
  rulesVersion: RulesVersion;
  /** Drives the deterministic log jitter only; frozen into the manifest. */
  seed: number;
  map: string[];
  bridges: TemplateBridge[];
};

/** What each map character means: its terrain and how many logs it holds. */
export type CellMeaning = {
  tile: TileId;
  logs: number;
  start?: true;
  lodge?: true;
  bridge?: BridgeMarker;
};

export const LEGEND: Readonly<Record<string, CellMeaning>> = {
  '.': { tile: Tile.GRASS, logs: 0 },
  ':': { tile: Tile.PATH, logs: 0 },
  '~': { tile: Tile.WATER, logs: 0 },
  T: { tile: Tile.TREE, logs: 0 },
  '#': { tile: Tile.ROCK, logs: 0 },
  A: { tile: Tile.WATER, logs: 0, bridge: 'A' },
  B: { tile: Tile.WATER, logs: 0, bridge: 'B' },
  C: { tile: Tile.WATER, logs: 0, bridge: 'C' },
  o: { tile: Tile.GRASS, logs: 1 },
  '2': { tile: Tile.GRASS, logs: 2 },
  '3': { tile: Tile.GRASS, logs: 3 },
  '4': { tile: Tile.GRASS, logs: 4 },
  '@': { tile: Tile.PATH, logs: 0, start: true },
  H: { tile: Tile.PATH, logs: 0, lodge: true },
};

/** Challenge IDs are `bb-<dayKey>-<templateId>` and must fit ID_PATTERN. */
export const MAX_TEMPLATE_ID_LENGTH = 50;

const TEMPLATE_KEYS = [
  'templateId', 'templateVersion', 'family', 'title', 'description', 'intent',
  'rulesVersion', 'seed', 'map', 'bridges',
] as const;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A run of bridge cells as tile coordinates, in ascending tile order. */
export type BridgeRun = { cells: [number, number][]; anchors: [[number, number], [number, number]] };

/**
 * The cells and anchor tiles of a straight run of `marker` in `map`, or a
 * reason it is not one.
 */
export const bridgeRun = (map: readonly string[], marker: BridgeMarker): BridgeRun | string => {
  const cells: [number, number][] = [];
  map.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) if (row[x] === marker) cells.push([x, y]);
  });
  if (cells.length === 0) return `marker ${marker} does not appear in the map`;
  const [fx, fy] = cells[0]!;
  const [lx, ly] = cells[cells.length - 1]!;
  const horizontal = cells.every(([, y]) => y === fy) && lx - fx === cells.length - 1;
  const vertical = cells.every(([x]) => x === fx) && ly - fy === cells.length - 1;
  if (!horizontal && !vertical) {
    return `marker ${marker} must form one straight, unbroken horizontal or vertical run`;
  }
  // A single cell counts as horizontal: anchors west and east of it.
  const [dx, dy] = horizontal ? [1, 0] : [0, 1];
  const anchors: [[number, number], [number, number]] = [
    [fx - dx, fy - dy],
    [lx + dx, ly + dy],
  ];
  const side = map.length;
  for (const [ax, ay] of anchors) {
    if (ax < 0 || ay < 0 || ax >= side || ay >= side) {
      return `marker ${marker} run reaches the map edge, leaving no anchor tile`;
    }
  }
  return { cells, anchors };
};

/**
 * Validates an untrusted template (parsed JSON). Errors name the field, and
 * map errors name the row and column.
 */
export const parseTemplate = (input: unknown): ParseResult<ChallengeTemplate> => {
  const errors: FieldError[] = [];
  const fail = (path: string, message: string): void => {
    errors.push({ path, message });
  };
  if (!isObj(input)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] };

  for (const key of Object.keys(input)) {
    if (!(TEMPLATE_KEYS as readonly string[]).includes(key)) fail(key, 'unknown field');
  }
  for (const key of TEMPLATE_KEYS) if (!(key in input)) fail(key, 'missing');

  const id = (path: string, value: unknown, maxLength: number): void => {
    if (typeof value !== 'string' || !ID_PATTERN.test(value) || value.length > maxLength) {
      fail(path, `must match ^[a-z0-9][a-z0-9-]+$ with at most ${maxLength} characters`);
    }
  };
  const str = (path: string, value: unknown, max: number): void => {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
      fail(path, `must be a nonblank string of at most ${max} characters`);
    }
  };

  id('templateId', input.templateId, MAX_TEMPLATE_ID_LENGTH);
  if (!Number.isSafeInteger(input.templateVersion) || (input.templateVersion as number) < 1 ||
      (input.templateVersion as number) > 10_000) {
    fail('templateVersion', 'must be an integer 1-10000');
  }
  if (!(TEMPLATE_FAMILIES as readonly unknown[]).includes(input.family)) {
    fail('family', `must be one of ${TEMPLATE_FAMILIES.join(', ')}`);
  }
  str('title', input.title, 60);
  str('description', input.description, 160);
  str('intent', input.intent, 600);
  if (!isRulesVersion(input.rulesVersion)) fail('rulesVersion', 'unsupported rules version');
  if (!Number.isSafeInteger(input.seed) || (input.seed as number) < 0 || (input.seed as number) > 0xffffffff) {
    fail('seed', 'must be an integer 0-4294967295');
  }

  const rules = isRulesVersion(input.rulesVersion) ? RULES[input.rulesVersion] : RULES['bb-rules-1'];
  const side = rules.worldTiles;
  const map = input.map;
  const markersInMap = new Set<string>();
  let mapOk = false;
  if (!Array.isArray(map) || map.length !== side) {
    fail('map', `must be an array of ${side} rows`);
  } else {
    let starts = 0;
    let lodges = 0;
    const before = errors.length;
    map.forEach((row, y) => {
      if (typeof row !== 'string' || row.length !== side) {
        fail(`map[${y}]`, `must be a string of ${side} characters`);
        return;
      }
      for (let x = 0; x < side; x += 1) {
        const meaning = LEGEND[row[x]!];
        if (!meaning) {
          fail(`map[${y}]`, `unknown character ${JSON.stringify(row[x])} at column ${x}`);
          continue;
        }
        if (meaning.start) starts += 1;
        if (meaning.lodge) lodges += 1;
        if (meaning.bridge) markersInMap.add(meaning.bridge);
      }
    });
    if (starts !== 1) fail('map', `must contain exactly one @ (player start), found ${starts}`);
    if (lodges !== 1) fail('map', `must contain exactly one H (lodge), found ${lodges}`);
    mapOk = errors.length === before;
  }

  const bridges = input.bridges;
  if (!Array.isArray(bridges) || bridges.length > rules.maxBridges) {
    fail('bridges', `must be an array of 0-${rules.maxBridges} bridges`);
  } else {
    const seenIds = new Set<string>();
    const seenMarkers = new Set<string>();
    bridges.forEach((bridge, i) => {
      const path = `bridges[${i}]`;
      if (!isObj(bridge)) return fail(path, 'must be an object');
      for (const key of Object.keys(bridge)) {
        if (!['marker', 'id', 'cost'].includes(key)) fail(`${path}.${key}`, 'unknown field');
      }
      id(`${path}.id`, bridge.id, 64);
      if (typeof bridge.id === 'string') {
        if (seenIds.has(bridge.id)) fail(`${path}.id`, `duplicate ID ${bridge.id}`);
        seenIds.add(bridge.id);
      }
      if (!Number.isSafeInteger(bridge.cost) || (bridge.cost as number) < rules.minBridgeCost ||
          (bridge.cost as number) > rules.maxBridgeCost) {
        fail(`${path}.cost`, `must be an integer ${rules.minBridgeCost}-${rules.maxBridgeCost}`);
      }
      if (!(BRIDGE_MARKERS as readonly unknown[]).includes(bridge.marker)) {
        return fail(`${path}.marker`, `must be one of ${BRIDGE_MARKERS.join(', ')}`);
      }
      const marker = bridge.marker as BridgeMarker;
      if (seenMarkers.has(marker)) fail(`${path}.marker`, `duplicate marker ${marker}`);
      seenMarkers.add(marker);
      if (mapOk) {
        const run = bridgeRun(map as string[], marker);
        if (typeof run === 'string') fail(`${path}.marker`, run);
      }
    });
    for (const marker of markersInMap) {
      if (!seenMarkers.has(marker)) fail('map', `bridge marker ${marker} has no entry in bridges`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: input as unknown as ChallengeTemplate };
};
