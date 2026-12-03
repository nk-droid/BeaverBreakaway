import type { Deps } from '../../shared/contracts/platform.ts';
import {
  addDays,
  competitionState,
  dayKeyOf,
  dayWindow,
  type CompetitionState,
  type DayKey,
} from '../../shared/contracts/time.ts';
import { loadChallenge, readDayChallengeId } from '../storage/index.ts';

/**
 * Owner: A50. Finalization needs no job: competition state is derived from
 * server time and the void flag (DAILY_CHALLENGES.md "Competition lifecycle
 * and midnight"), and the API enforces every window itself. The watchdog
 * only reports these states as health. Nothing here writes, so a late or
 * repeated run can never extend a start, submission or finalization window.
 */

export type DayCompetition = {
  dayKey: DayKey;
  challengeId: string | null;
  state: CompetitionState;
  finalizesAt: number;
};

/** Yesterday and today, as of `now`. */
export const competitionStatus = async (deps: Deps, now: number): Promise<DayCompetition[]> => {
  const today = dayKeyOf(now);
  return Promise.all(
    [addDays(today, -1), today].map(async (dayKey) => {
      const challengeId = await readDayChallengeId(deps, dayKey);
      const loaded = challengeId ? await loadChallenge(deps, challengeId) : null;
      const voided = loaded?.ok === true && loaded.record.voided !== null;
      const window = dayWindow(dayKey);
      return { dayKey, challengeId, state: competitionState(now, window, voided), finalizesAt: window.finalizesAt };
    })
  );
};

/** e.g. "2026-12-04=GRACE 2026-12-05=OPEN(no challenge)". */
export const describeCompetitions = (rows: readonly DayCompetition[]): string =>
  rows.map((row) => `${row.dayKey}=${row.state}${row.challengeId ? '' : '(no challenge)'}`).join(' ');
