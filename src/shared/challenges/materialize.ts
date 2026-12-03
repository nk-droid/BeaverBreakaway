import { withContentHash, type DailyManifest, type LogSpec, type ManifestBody, type Position } from '../contracts/manifest.ts';
import { RULES } from '../contracts/rules.ts';
import { dayWindow, isoOf, type DayKey } from '../contracts/time.ts';
import { LEGEND, bridgeRun, type ChallengeTemplate } from './template.ts';

/**
 * Turns a parsed template into a frozen DailyManifest. Pure and
 * deterministic: the same template, day and daily number always give the
 * same bytes and content hash. Every position is an integer world unit.
 *
 * Changing anything here that alters output requires a new
 * GENERATOR_VERSION. Already materialized dailies are files and never
 * regenerate (D02), so old days keep their maps.
 */
export const GENERATOR_VERSION = 'bb-template-1';

export type MaterializeOptions = { dayKey: DayKey; dailyNumber: number };

export const challengeIdFor = (dayKey: DayKey, templateId: string): string =>
  `bb-${dayKey}-${templateId}`;

/** Mulberry32: 32-bit integer PRNG, identical on every JavaScript runtime. */
export const seededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
};

/** Uniform integer in [-span, span] from one PRNG draw. */
const jitter = (next: () => number, span: number): number => (next() % (2 * span + 1)) - span;

/** Largest offset of a single log from its tile centre, per axis. */
export const LOG_JITTER = 160;
/** Offsets of the logs in a pile, before a smaller jitter. Keeps every log inside its tile. */
export const PILE_OFFSETS: Readonly<Record<number, readonly (readonly [number, number])[]>> = {
  2: [[-200, -110], [190, 130]],
  3: [[-210, -150], [220, -90], [-20, 200]],
  4: [[-210, -190], [200, -170], [-190, 190], [210, 180]],
};
export const PILE_JITTER = 48;

export const materialize = (template: ChallengeTemplate, options: MaterializeOptions): DailyManifest => {
  const rules = RULES[template.rulesVersion];
  const size = rules.tileSize;
  const side = rules.worldTiles;
  const centre = (x: number, y: number): Position => ({
    positionX: x * size + size / 2,
    positionY: y * size + size / 2,
  });

  const next = seededRandom(template.seed);
  const tiles: number[] = [];
  const logs: LogSpec[] = [];
  let playerStart: Position | null = null;
  let lodge: Position | null = null;

  for (let y = 0; y < side; y += 1) {
    const row = template.map[y]!;
    for (let x = 0; x < side; x += 1) {
      const meaning = LEGEND[row[x]!];
      if (!meaning) throw new Error(`Unparsed template: map[${y}] column ${x}`);
      tiles.push(meaning.tile);
      if (meaning.start) playerStart = centre(x, y);
      if (meaning.lodge) lodge = centre(x, y);
      const base = centre(x, y);
      const offsets = meaning.logs === 1 ? [[0, 0] as const] : (PILE_OFFSETS[meaning.logs] ?? []);
      const span = meaning.logs === 1 ? LOG_JITTER : PILE_JITTER;
      for (const [ox, oy] of offsets) {
        const dx = ox + jitter(next, span);
        const dy = oy + jitter(next, span);
        logs.push({
          id: `log-${String(logs.length + 1).padStart(2, '0')}`,
          positionX: base.positionX + dx,
          positionY: base.positionY + dy,
        });
      }
    }
  }
  if (!playerStart || !lodge) throw new Error('Unparsed template: missing start or lodge');

  const bridges = template.bridges.map((bridge) => {
    const run = bridgeRun(template.map, bridge.marker);
    if (typeof run === 'string') throw new Error(`Unparsed template: ${run}`);
    return {
      id: bridge.id,
      cost: bridge.cost,
      cells: run.cells.map(([x, y]) => y * side + x),
      anchors: run.anchors.map(([x, y]) => centre(x, y)),
    };
  });

  const window = dayWindow(options.dayKey);
  const body: ManifestBody = {
    schemaVersion: 1,
    challengeId: challengeIdFor(options.dayKey, template.templateId),
    dailyNumber: options.dailyNumber,
    dayKey: options.dayKey,
    title: template.title,
    description: template.description,
    templateId: template.templateId,
    templateVersion: template.templateVersion,
    generatorVersion: GENERATOR_VERSION,
    rulesVersion: template.rulesVersion,
    seed: template.seed,
    opensAt: isoOf(window.opensAt),
    closesAt: isoOf(window.closesAt),
    durationTicks: 1800,
    world: { widthTiles: 24, heightTiles: 24, tileSizeUnits: 1024, tiles },
    playerStart,
    lodge: { ...lodge, bankRadius: rules.bankRadius },
    logs,
    bridges,
  };
  return withContentHash(body);
};
