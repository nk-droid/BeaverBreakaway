import { DIRECTIONS_V1 } from './directions.ts';

/**
 * The immutable rules registry. Every value that can change a score lives
 * here, keyed by rules version. Changing any of them requires a new version
 * and new replay fixtures; a live challenge never changes rules.
 */

export const RULES_V1 = 'bb-rules-1' as const;
export type RulesVersion = typeof RULES_V1;
export const SUPPORTED_RULES: readonly RulesVersion[] = [RULES_V1];
export const isRulesVersion = (value: unknown): value is RulesVersion =>
  value === RULES_V1;

/** Terrain tile IDs in a manifest's `world.tiles`. */
export const Tile = {
  GRASS: 0,
  PATH: 1,
  WATER: 2,
  TREE: 3,
  ROCK: 4,
} as const;
export type TileId = (typeof Tile)[keyof typeof Tile];
export const TILE_IDS: readonly TileId[] = [0, 1, 2, 3, 4];
/** Walkable without a bridge. Open bridge cells (always WATER) also become walkable. */
export const isWalkableTile = (tile: number): boolean =>
  tile === Tile.GRASS || tile === Tile.PATH;

export type Rules = {
  version: RulesVersion;
  ticksPerSecond: number;
  /** Exactly 1,800 ticks per round. */
  durationTicks: number;
  /** Input is sampled once every this many ticks (10 Hz). */
  ticksPerSample: number;
  /** Exactly 600 samples per complete run. */
  inputSamples: number;
  worldTiles: number;
  tileSize: number;
  /** Movement per tick along a unit direction, before table rounding. */
  speedPerTick: number;
  /**
   * The beaver collides as an axis-aligned square with this half-extent
   * ("collision radius"). Half-open intervals: the box covers
   * [x - r, x + r) and a tile covers [t*1024, (t+1)*1024).
   */
  playerRadius: number;
  /** Inclusive: a log is collectable if squared distance <= pickupRadius^2. */
  pickupRadius: number;
  /** The only bank radius a v1 manifest may declare (inclusive). */
  bankRadius: number;
  /** Inclusive squared-distance check from the beaver to a bridge anchor. */
  bridgeActivation: number;
  carryLimit: number;
  /** Movement is locked for exactly this many ticks after a build starts. */
  buildTicks: number;
  minBridgeCost: number;
  maxBridgeCost: number;
  maxLogs: number;
  maxBridges: number;
  directionCount: number;
  /** Direction index meaning "no movement". */
  idleDirection: number;
  /** Integer movement vectors, length directionCount. */
  directions: readonly (readonly [number, number])[];
};

export const RULES: Readonly<Record<RulesVersion, Rules>> = {
  [RULES_V1]: {
    version: RULES_V1,
    ticksPerSecond: 30,
    durationTicks: 1800,
    ticksPerSample: 3,
    inputSamples: 600,
    worldTiles: 24,
    tileSize: 1024,
    speedPerTick: 128,
    playerRadius: 287,
    pickupRadius: 717,
    bankRadius: 1126,
    bridgeActivation: 1024,
    carryLimit: 12,
    buildTicks: 15,
    minBridgeCost: 2,
    maxBridgeCost: 5,
    maxLogs: 96,
    maxBridges: 3,
    directionCount: 256,
    idleDirection: 256,
    directions: DIRECTIONS_V1,
  },
};

export const rulesFor = (version: string): Rules | null =>
  isRulesVersion(version) ? RULES[version] : null;

/** Eight-way keyboard directions as table indexes (screen y grows downward). */
export const Compass = {
  E: 0,
  SE: 32,
  S: 64,
  SW: 96,
  W: 128,
  NW: 160,
  N: 192,
  NE: 224,
  IDLE: 256,
} as const;
