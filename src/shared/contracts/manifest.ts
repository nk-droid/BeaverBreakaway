import { canonicalHash } from './canonical.ts';
import { RULES, TILE_IDS, isRulesVersion, type RulesVersion } from './rules.ts';
import { DAY_MS, dayStartMs, isDayKey, isoOf, parseIso, type DayKey } from './time.ts';

/**
 * The immutable daily challenge (DAILY_CHALLENGES.md). The full map is
 * materialized; nothing gameplay-relevant is derived from the seed at load.
 */
export type Position = { positionX: number; positionY: number };

export type BridgeSpec = {
  id: string;
  cost: number;
  /** Tile indexes (y * 24 + x) that become walkable when the bridge opens. */
  cells: number[];
  anchors: Position[];
};

export type LogSpec = { id: string } & Position;

export type DailyManifest = {
  schemaVersion: 1;
  challengeId: string;
  dailyNumber: number;
  dayKey: DayKey;
  title: string;
  description: string;
  templateId: string;
  templateVersion: number;
  generatorVersion: string;
  rulesVersion: RulesVersion;
  seed: number;
  /** ISO instants; must equal the UTC window of dayKey. */
  opensAt: string;
  closesAt: string;
  durationTicks: 1800;
  world: {
    widthTiles: 24;
    heightTiles: 24;
    tileSizeUnits: 1024;
    tiles: number[];
  };
  playerStart: Position;
  lodge: Position & { bankRadius: number };
  logs: LogSpec[];
  bridges: BridgeSpec[];
  contentHash: string;
};

/** Everything except the hash, which is computed over this. */
export type ManifestBody = Omit<DailyManifest, 'contentHash'>;

/** The only fields a Reddit post carries (public, small, no secrets). */
export type DailyPostData = {
  kind: 'daily';
  challengeId: string;
  dayKey: DayKey;
  contentHash: string;
  rulesVersion: RulesVersion;
};

export const MANIFEST_SCHEMA_VERSION = 1 as const;
/** Generous upper bound on a serialized manifest accepted from a moderator. */
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const HASH_PATTERN = /^[0-9a-f]{64}$/;

export const computeContentHash = (body: ManifestBody | DailyManifest): string => {
  const { contentHash: _ignored, ...rest } = body as DailyManifest;
  return canonicalHash(rest);
};

export const withContentHash = (body: ManifestBody): DailyManifest => ({
  ...body,
  contentHash: computeContentHash(body),
});

export const postDataFor = (manifest: DailyManifest): DailyPostData => ({
  kind: 'daily',
  challengeId: manifest.challengeId,
  dayKey: manifest.dayKey,
  contentHash: manifest.contentHash,
  rulesVersion: manifest.rulesVersion,
});

export type FieldError = { path: string; message: string };
export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isInt = (value: unknown): value is number => Number.isSafeInteger(value);

const MANIFEST_KEYS = [
  'schemaVersion', 'challengeId', 'dailyNumber', 'dayKey', 'title', 'description',
  'templateId', 'templateVersion', 'generatorVersion', 'rulesVersion', 'seed',
  'opensAt', 'closesAt', 'durationTicks', 'world', 'playerStart', 'lodge', 'logs',
  'bridges', 'contentHash',
] as const;

/**
 * Structural validation of an untrusted manifest: exact keys, types, ranges,
 * supported versions, unique IDs and the content hash. Map design checks
 * (topology, reachability, softlocks, zone overlap) live in the challenge
 * validator, which runs on top of this.
 */
export const parseManifest = (input: unknown): ParseResult<DailyManifest> => {
  const errors: FieldError[] = [];
  const fail = (path: string, message: string): void => {
    errors.push({ path, message });
  };
  if (!isObj(input)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] };

  const exactKeys = (obj: Obj, keys: readonly string[], path: string): void => {
    for (const key of Object.keys(obj)) {
      if (!keys.includes(key)) fail(`${path}${key}`, 'unknown field');
    }
    for (const key of keys) {
      if (!(key in obj)) fail(`${path}${key}`, 'missing');
    }
  };
  exactKeys(input, MANIFEST_KEYS, '');

  const str = (path: string, value: unknown, min: number, max: number): void => {
    if (typeof value !== 'string' || value.length < min || value.length > max) {
      fail(path, `must be a string of ${min}-${max} characters`);
    }
  };
  const int = (path: string, value: unknown, min: number, max: number): void => {
    if (!isInt(value) || value < min || value > max) fail(path, `must be an integer ${min}-${max}`);
  };

  if (input.schemaVersion !== MANIFEST_SCHEMA_VERSION) fail('schemaVersion', 'must be 1');
  if (typeof input.challengeId !== 'string' || !ID_PATTERN.test(input.challengeId)) {
    fail('challengeId', 'must match ^[a-z0-9][a-z0-9-]{1,63}$');
  }
  int('dailyNumber', input.dailyNumber, 1, 100_000);
  if (!isDayKey(input.dayKey)) fail('dayKey', 'must be a valid YYYY-MM-DD');
  str('title', input.title, 1, 60);
  str('description', input.description, 1, 160);
  if (typeof input.templateId !== 'string' || !ID_PATTERN.test(input.templateId)) {
    fail('templateId', 'must match ^[a-z0-9][a-z0-9-]{1,63}$');
  }
  int('templateVersion', input.templateVersion, 1, 10_000);
  str('generatorVersion', input.generatorVersion, 1, 40);
  if (!isRulesVersion(input.rulesVersion)) fail('rulesVersion', 'unsupported rules version');
  int('seed', input.seed, 0, 0xffffffff);

  const opens = parseIso(input.opensAt);
  const closes = parseIso(input.closesAt);
  if (opens === null) fail('opensAt', 'must be an ISO instant like 2026-12-05T00:00:00.000Z');
  if (closes === null) fail('closesAt', 'must be an ISO instant like 2026-12-06T00:00:00.000Z');
  if (isDayKey(input.dayKey) && opens !== null && closes !== null) {
    const start = dayStartMs(input.dayKey);
    if (opens !== start) fail('opensAt', `must be ${isoOf(start)} for ${input.dayKey}`);
    if (closes !== start + DAY_MS) fail('closesAt', `must be ${isoOf(start + DAY_MS)} for ${input.dayKey}`);
  }

  const rules = isRulesVersion(input.rulesVersion) ? RULES[input.rulesVersion] : RULES['bb-rules-1'];
  if (input.durationTicks !== rules.durationTicks) fail('durationTicks', `must be ${rules.durationTicks}`);

  const side = rules.worldTiles;
  const span = side * rules.tileSize;
  const pos = (path: string, value: unknown): value is Position => {
    if (!isObj(value)) {
      fail(path, 'must be an object');
      return false;
    }
    exactKeys(value, ['positionX', 'positionY'], `${path}.`);
    const before = errors.length;
    int(`${path}.positionX`, value.positionX, 0, span - 1);
    int(`${path}.positionY`, value.positionY, 0, span - 1);
    return errors.length === before;
  };

  const world = input.world;
  if (!isObj(world)) fail('world', 'must be an object');
  else {
    exactKeys(world, ['widthTiles', 'heightTiles', 'tileSizeUnits', 'tiles'], 'world.');
    if (world.widthTiles !== side) fail('world.widthTiles', `must be ${side}`);
    if (world.heightTiles !== side) fail('world.heightTiles', `must be ${side}`);
    if (world.tileSizeUnits !== rules.tileSize) fail('world.tileSizeUnits', `must be ${rules.tileSize}`);
    if (!Array.isArray(world.tiles) || world.tiles.length !== side * side) {
      fail('world.tiles', `must be an array of ${side * side} tile IDs`);
    } else {
      world.tiles.forEach((tile, i) => {
        if (!TILE_IDS.includes(tile as never)) fail(`world.tiles[${i}]`, 'unknown tile ID');
      });
    }
  }

  pos('playerStart', input.playerStart);
  const lodge = input.lodge;
  if (!isObj(lodge)) fail('lodge', 'must be an object');
  else {
    exactKeys(lodge, ['positionX', 'positionY', 'bankRadius'], 'lodge.');
    int('lodge.positionX', lodge.positionX, 0, span - 1);
    int('lodge.positionY', lodge.positionY, 0, span - 1);
    if (lodge.bankRadius !== rules.bankRadius) fail('lodge.bankRadius', `must be ${rules.bankRadius}`);
  }

  const ids = new Set<string>();
  const uniqueId = (path: string, value: unknown): void => {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail(path, 'must match ^[a-z0-9][a-z0-9-]{1,63}$');
    else if (ids.has(value)) fail(path, `duplicate ID ${value}`);
    else ids.add(value);
  };

  if (!Array.isArray(input.logs) || input.logs.length < 1 || input.logs.length > rules.maxLogs) {
    fail('logs', `must be an array of 1-${rules.maxLogs} logs`);
  } else {
    input.logs.forEach((log, i) => {
      const path = `logs[${i}]`;
      if (!isObj(log)) return fail(path, 'must be an object');
      exactKeys(log, ['id', 'positionX', 'positionY'], `${path}.`);
      uniqueId(`${path}.id`, log.id);
      int(`${path}.positionX`, log.positionX, 0, span - 1);
      int(`${path}.positionY`, log.positionY, 0, span - 1);
    });
  }

  if (!Array.isArray(input.bridges) || input.bridges.length > rules.maxBridges) {
    fail('bridges', `must be an array of 0-${rules.maxBridges} bridges`);
  } else {
    input.bridges.forEach((bridge, i) => {
      const path = `bridges[${i}]`;
      if (!isObj(bridge)) return fail(path, 'must be an object');
      exactKeys(bridge, ['id', 'cost', 'cells', 'anchors'], `${path}.`);
      uniqueId(`${path}.id`, bridge.id);
      int(`${path}.cost`, bridge.cost, rules.minBridgeCost, rules.maxBridgeCost);
      if (!Array.isArray(bridge.cells) || bridge.cells.length < 1 || bridge.cells.length > 8) {
        fail(`${path}.cells`, 'must be an array of 1-8 tile indexes');
      } else {
        const seen = new Set<number>();
        bridge.cells.forEach((cell, j) => {
          if (!isInt(cell) || cell < 0 || cell >= side * side) fail(`${path}.cells[${j}]`, 'invalid tile index');
          else if (seen.has(cell)) fail(`${path}.cells[${j}]`, 'duplicate cell');
          else seen.add(cell);
        });
      }
      if (!Array.isArray(bridge.anchors) || bridge.anchors.length !== 2) {
        fail(`${path}.anchors`, 'must have exactly two anchors');
      } else {
        bridge.anchors.forEach((anchor, j) => pos(`${path}.anchors[${j}]`, anchor));
      }
    });
  }

  if (typeof input.contentHash !== 'string' || !HASH_PATTERN.test(input.contentHash)) {
    fail('contentHash', 'must be 64 lowercase hex characters');
  }
  if (errors.length > 0) return { ok: false, errors };

  const manifest = input as unknown as DailyManifest;
  const expected = computeContentHash(manifest);
  if (manifest.contentHash !== expected) {
    return { ok: false, errors: [{ path: 'contentHash', message: `does not match content (expected ${expected})` }] };
  }
  return { ok: true, value: manifest };
};

export const parsePostData = (input: unknown): DailyPostData | null => {
  if (!isObj(input)) return null;
  const keys = Object.keys(input).sort().join(',');
  if (keys !== 'challengeId,contentHash,dayKey,kind,rulesVersion') return null;
  if (
    input.kind !== 'daily' ||
    typeof input.challengeId !== 'string' ||
    !ID_PATTERN.test(input.challengeId) ||
    !isDayKey(input.dayKey) ||
    typeof input.contentHash !== 'string' ||
    !HASH_PATTERN.test(input.contentHash) ||
    !isRulesVersion(input.rulesVersion)
  ) {
    return null;
  }
  return input as DailyPostData;
};
