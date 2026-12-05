import { createHash } from 'node:crypto';
import type { DayKey } from '../../shared/contracts/time.ts';
import { randomName } from '../../shared/names.ts';

/**
 * Stand-in names on the server (D-045). The shared generator only ever sees
 * a one-way seed: an account's seed is SHA-256 over (day, user ID), so the
 * same account has the same stand-in on the leaderboard and in a live race
 * that day, a different one on other days, and nothing reveals the ID. A
 * guest's seed is its seat ID, which is already a hash of the loid (D-046).
 */

/** The one-way seed for an account's stand-in on `day`. */
export const standInSeed = (day: DayKey, userId: string): string =>
  createHash('sha256').update(`bb-name:${day}:${userId}`).digest('hex');

/** The stand-in for an account whose name can't be resolved, on `day`. */
export const standInName = (day: DayKey, userId: string): string => randomName(standInSeed(day, userId));
