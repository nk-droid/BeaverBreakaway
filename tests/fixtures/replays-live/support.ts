/**
 * Test support for the bb-live-1 suites: stepping every slot, filtering
 * live events, building per-slot transcripts with null (missing) samples,
 * and the run-length frame format of the live golden fixtures.
 */
import type { InputSample } from '../../../src/shared/contracts/engine.ts';
import type { LiveEvent, LiveGame } from '../../../src/shared/contracts/live.ts';
import { stepLiveGame } from '../../../src/shared/game/live/index.ts';
import { SAMPLES } from '../replays/support.ts';

export type SlotFrames = readonly (InputSample | null)[];

/** Steps up to `ticks` ticks (stopping when finished), feeding frames[slot]. */
export const liveAdvance = (game: LiveGame, frames: readonly SlotFrames[], ticks: number): LiveEvent[] => {
  const events: LiveEvent[] = [];
  for (let i = 0; i < ticks && !game.state.finished; i += 1) {
    const tick = game.state.tick;
    const samples = frames.map((slot) => (tick % 3 === 0 ? (slot[tick / 3] ?? null) : null));
    events.push(...stepLiveGame(game, samples));
  }
  return events;
};

export const liveAdvanceTo = (game: LiveGame, frames: readonly SlotFrames[], tick: number): LiveEvent[] =>
  liveAdvance(game, frames, tick - game.state.tick);

export const liveOfType = <T extends LiveEvent['type']>(
  events: readonly LiveEvent[],
  type: T
): Extract<LiveEvent, { type: T }>[] =>
  events.filter((event): event is Extract<LiveEvent, { type: T }> => event.type === type);

/** 600 null samples: a player whose input never arrived. */
export const absent = (): (InputSample | null)[] => new Array<InputSample | null>(SAMPLES).fill(null);

/** One run of a live fixture: [direction or -1 for null, build 0|1, count]. */
export type LiveRun = [direction: number, build: number, count: number];

export const encodeLiveRuns = (frames: SlotFrames): LiveRun[] => {
  const runs: LiveRun[] = [];
  for (const frame of frames) {
    const direction = frame === null ? -1 : frame.direction;
    const build = frame !== null && frame.build ? 1 : 0;
    const last = runs.at(-1);
    if (last !== undefined && last[0] === direction && last[1] === build) last[2] += 1;
    else runs.push([direction, build, 1]);
  }
  return runs;
};

export const decodeLiveRuns = (runs: readonly LiveRun[]): (InputSample | null)[] => {
  const frames: (InputSample | null)[] = [];
  for (const [direction, build, count] of runs) {
    for (let i = 0; i < count; i += 1) {
      frames.push(direction === -1 ? null : { sample: frames.length, direction, build: build === 1 });
    }
  }
  return frames;
};
