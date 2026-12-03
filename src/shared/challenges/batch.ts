import { addDays, dailyNumber, daysBetween, type DayKey } from '../contracts/time.ts';

/**
 * The daily template rotation (pure). Shared by scripts/prepare-daily-batch.ts
 * and the moderator "prepare" action, so both give the same template for
 * the same day.
 */

/**
 * Launch-week order: the introductory shortcut first, then alternating
 * decisions (stay home, pick a fork, free loop or crossing, a far grove,
 * expensive versus cheap, a chain) so no family repeats on consecutive days.
 */
export const DEFAULT_SCHEDULE = [
  'mill-creek',
  'hearth-meadow',
  'beaver-fork',
  'oxbow-bend',
  'far-grove',
  'split-rock',
  'stepping-stones',
] as const;

export type BatchSlot = {
  dayKey: DayKey;
  /** Daily number from the anchor day (Daily #1); below 1 for a day before it. */
  dailyNumber: number;
  templateId: string;
};

export type BatchPlan = {
  /** First day to plan. */
  startDay: DayKey;
  /** Consecutive days to plan. */
  days: number;
  /**
   * Daily #1 and the rotation's first slot. The launch day when one is set;
   * otherwise the start day. Anchoring the rotation keeps a day's template
   * the same however often a batch is prepared.
   */
  anchorDay: DayKey;
  schedule?: readonly string[];
};

/** One slot per day: the day, its daily number and its template, rotating through `schedule` from the anchor day. */
export const planBatch = ({ startDay, days, anchorDay, schedule = DEFAULT_SCHEDULE }: BatchPlan): BatchSlot[] => {
  if (schedule.length === 0) return [];
  const length = schedule.length;
  return Array.from({ length: Math.max(0, Math.floor(days)) }, (_, i) => {
    const dayKey = addDays(startDay, i);
    const offset = daysBetween(anchorDay, dayKey);
    return {
      dayKey,
      dailyNumber: dailyNumber(anchorDay, dayKey),
      templateId: schedule[((offset % length) + length) % length] as string,
    };
  });
};
