import type { Deps } from '../../shared/contracts/platform.ts';
import { QUEUE_WARNING_DEPTH } from '../../shared/contracts/storage.ts';
import { addDays, dayKeyOf, type DayKey } from '../../shared/contracts/time.ts';
import { competitionStatus, describeCompetitions, type DayCompetition } from '../services/finalize.ts';
import { settleFinishedRounds } from '../services/live.ts';
import { defaultLiveEngine, type LiveScorer } from '../services/live-engine.ts';
import { ensureAutoApprovedDay } from '../services/autoContent.ts';
import {
  approvedFutureDays,
  ensureDailyPublished,
  isUncertain,
  loadPublication,
  publishingSettings,
  reconcile,
  type PublishResult,
} from '../services/publication.ts';
import { describePublication, publicationOk, recordHealth } from './health.ts';

/**
 * Owner: A50. The five-minute watchdog (POSTING_AND_OPERATIONS.md
 * "Scheduling", "Observability and operator responses"):
 *  - publishing enabled: ensure today (discovers a missed day without
 *    waiting for the next midnight; never creates while uncertain);
 *  - publishing disabled: only reconcile an uncertain publication;
 *  - yesterday is only ever reconciled, never created;
 *  - records queue depth (warning below QUEUE_WARNING_DEPTH approved future
 *    days) and the derived competition states. It never extends a window;
 *  - scores and ranks finished live rounds nobody asked a result for (C7,
 *    settleFinishedRounds: idempotent, so repeated runs change nothing).
 */

export const WATCHDOG_ACTOR = { kind: 'watchdog' } as const;

export type WatchdogReport = {
  today: DayKey;
  publishingEnabled: boolean;
  /** Today's ensure (enabled) or reconciliation (disabled, only when uncertain). */
  publication: PublishResult | null;
  /** Yesterday's reconciliation, only when uncertain. */
  yesterday: PublishResult | null;
  queueDepth: number;
  queueWarning: boolean;
  competitions: DayCompetition[];
  /** Finished live matches settled this run, and the ones that could not be. */
  live: { matches: number; failed: number };
};

/** Reconciles a day only if its publication is uncertain; otherwise reads nothing more. */
export const reconcileIfUncertain = async (deps: Deps, dayKey: DayKey): Promise<PublishResult | null> => {
  const { record } = await loadPublication(deps, dayKey);
  if (!isUncertain(record, deps.clock.now())) return null;
  return reconcile(deps, dayKey, WATCHDOG_ACTOR);
};

export const runWatchdog = async (deps: Deps, liveEngine: LiveScorer = defaultLiveEngine): Promise<WatchdogReport> => {
  const now = deps.clock.now();
  const today = dayKeyOf(now);
  const settings = await publishingSettings(deps);

  const current = settings.publishingEnabled
    ? await ensureDailyPublished(deps, {
        dayKey: today,
        actor: WATCHDOG_ACTOR,
        prepareMissing: async (dayKey, launchDay) => {
          await ensureAutoApprovedDay(deps, dayKey, launchDay ?? dayKey);
        },
      })
    : await reconcileIfUncertain(deps, today);
  const yesterday = await reconcileIfUncertain(deps, addDays(today, -1));

  if (current) {
    await recordHealth(deps, 'publication', publicationOk(current), describePublication(current));
  } else {
    await recordHealth(deps, 'publication', true, `${today} publishing ${settings.status === 'ok' ? 'disabled' : `settings ${settings.status}`}; nothing uncertain`);
  }
  if (yesterday && !publicationOk(yesterday)) {
    await recordHealth(deps, 'publication', false, `${describePublication(yesterday)}; today: ${current ? describePublication(current) : 'idle'}`);
  }

  const queueDepth = (await approvedFutureDays(deps, today)).length;
  const queueWarning = queueDepth < QUEUE_WARNING_DEPTH;
  await recordHealth(
    deps,
    'queue',
    !queueWarning,
    `${queueDepth} approved future day(s)${queueWarning ? `; below ${QUEUE_WARNING_DEPTH}, prepare more content` : ''}`
  );

  const competitions = await competitionStatus(deps, now);
  await recordHealth(deps, 'finalize', true, describeCompetitions(competitions));

  let live: WatchdogReport['live'];
  try {
    live = await settleFinishedRounds(deps, liveEngine, now);
    await recordHealth(deps, 'live', live.failed === 0, `${live.matches} finished live match(es) settled, ${live.failed} not`);
  } catch {
    live = { matches: 0, failed: 1 };
    await recordHealth(deps, 'live', false, 'finished live rounds could not be read');
  }

  return {
    today,
    publishingEnabled: settings.publishingEnabled,
    publication: current,
    yesterday,
    queueDepth,
    queueWarning,
    competitions,
    live,
  };
};
