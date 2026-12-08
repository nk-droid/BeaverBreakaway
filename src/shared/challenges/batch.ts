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
  'mill-creek-west',
  'hearth-meadow-west',
  'beaver-fork-west',
  'oxbow-bend-west',
  'far-grove-west',
  'split-rock-west',
  'stepping-stones-west',
  'mill-creek-south',
  'hearth-meadow-south',
  'beaver-fork-south',
  'oxbow-bend-south',
  'far-grove-south',
  'split-rock-south',
  'stepping-stones-south',
  'mill-creek-north',
  'hearth-meadow-north',
  'beaver-fork-north',
  'oxbow-bend-north',
  'far-grove-north',
  'split-rock-north',
  'stepping-stones-north',
  'mill-creek-bend',
  'hearth-meadow-bend',
  'beaver-fork-bend',
  'oxbow-bend-bend',
  'far-grove-bend',
  'split-rock-bend',
  'stepping-stones-bend',
  'mill-creek-reach',
  'hearth-meadow-reach',
  'beaver-fork-reach',
  'oxbow-bend-reach',
  'far-grove-reach',
  'split-rock-reach',
  'stepping-stones-reach',
  'mill-creek-drift',
  'hearth-meadow-drift',
  'beaver-fork-drift',
  'oxbow-bend-drift',
  'far-grove-drift',
  'split-rock-drift',
  'stepping-stones-drift',
  'mill-creek-crest',
  'hearth-meadow-crest',
  'beaver-fork-crest',
  'oxbow-bend-crest',
  'far-grove-crest',
  'split-rock-crest',
  'stepping-stones-crest',
  'mill-creek-east-2',
  'beaver-fork-east-2',
  'oxbow-bend-east-2',
  'far-grove-east-2',
  'split-rock-east-2',
  'stepping-stones-east-2',
  'mill-creek-west-2',
  'beaver-fork-west-2',
  'oxbow-bend-west-2',
  'far-grove-west-2',
  'split-rock-west-2',
  'stepping-stones-west-2',
  'mill-creek-south-2',
  'hearth-meadow-south-2',
  'beaver-fork-south-2',
  'oxbow-bend-south-2',
  'split-rock-south-2',
  'stepping-stones-south-2',
  'mill-creek-north-2',
  'beaver-fork-north-2',
  'oxbow-bend-north-2',
  'split-rock-north-2',
  'stepping-stones-north-2',
  'mill-creek-bend-2',
  'beaver-fork-bend-2',
  'oxbow-bend-bend-2',
  'far-grove-bend-2',
  'split-rock-bend-2',
  'stepping-stones-bend-2',
  'mill-creek-reach-2',
  'hearth-meadow-reach-2',
  'beaver-fork-reach-2',
  'oxbow-bend-reach-2',
  'split-rock-reach-2',
  'stepping-stones-reach-2',
  'mill-creek-drift-2',
  'beaver-fork-drift-2',
  'oxbow-bend-drift-2',
  'far-grove-drift-2',
  'split-rock-drift-2',
  'stepping-stones-drift-2',
  'mill-creek-crest-2',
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
