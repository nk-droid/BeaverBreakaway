import type {
  ContentState,
  ModImportResponse,
  ModStatusResponse,
  PublicationState,
  PublicationView,
  QueueEntry,
  ValidationReport,
} from '../../shared/contracts/api.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import type { CompetitionState, DayKey } from '../../shared/contracts/time.ts';

/**
 * Response shapes of the moderator routes (src/server/routes/mod.ts). The
 * client cannot import server code, so these mirror the server's types;
 * tests/unit/mod-client-types.test.ts fails to compile if they drift.
 */

export type ContentSummary = {
  contentHash: string;
  dayKey: DayKey;
  challengeId: string;
  title: string;
  state: ContentState;
  ok: boolean;
  errors: number;
  warnings: number;
  importedAt: string;
};

export type ModDayView = {
  dayKey: DayKey;
  publication: PublicationView | null;
  uncertain: boolean;
  needsModerator: boolean;
  competition: {
    state: CompetitionState;
    challengeId: string | null;
    title: string | null;
    dailyNumber: number | null;
    voidReason: string | null;
  };
  post: { postId: string; canonical: boolean; removed: boolean } | null;
};

export type ModQueueDay = {
  dayKey: DayKey;
  dailyNumber: number | null;
  entry: QueueEntry | null;
  frozenChallengeId: string | null;
  candidates: ContentSummary[];
};

export type ModAuditView = { at: string; action: string; actor: string; dayKey: DayKey | null; reason: string; detail: string };

export type ModStatus = ModStatusResponse & {
  serverNow: string;
  days: ModDayView[];
  week: ModQueueDay[];
  imports: ContentSummary[];
  audit: ModAuditView[];
  storage: { ok: boolean; failing: string[] };
  cleanup: { backlog: number; backlogCapped: boolean; lastCompletedAt: string | null; inProgress: boolean };
  bundled: number;
};

export type ContentView = {
  contentHash: string;
  state: ContentState;
  manifest: DailyManifest;
  report: ValidationReport | null;
  importedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
};

export type ModRankingRow = { rank: number; userId: string; displayName: string; score: number; playerRef: string };
export type ModExcludedRow = {
  userId: string;
  displayName: string;
  playerRef: string;
  score: number | null;
  reason: string;
  excludedAt: string;
  restoredAt: string | null;
};
export type ModRankingsResponse = {
  dayKey: DayKey;
  page: number;
  pages: number;
  participants: number;
  rows: ModRankingRow[];
  excluded: ModExcludedRow[];
};

export type ApproveResult = {
  dayKey: DayKey;
  contentHash: string;
  status: 'approved' | 'replaced' | 'already-approved';
  replaced: string | null;
};

export type VoidResult = { dayKey: DayKey; challengeId: string; status: 'voided' | 'already-voided'; voidReason: string };

export type SettingsResult = { status: 'updated' | 'unchanged'; settings: { publishingEnabled: boolean; launchDay: DayKey | null } };

export type ModerateResult = {
  dayKey: DayKey;
  playerRef: string;
  status: 'excluded' | 'already-excluded' | 'restored' | 'not-excluded';
  score: number | null;
};

export type BundledImport = {
  file: number;
  dayKey: DayKey | null;
  contentHash: string | null;
  state: ContentState | null;
  error: string | null;
};

export type PublishStatus =
  | 'published'
  | 'existing'
  | 'adopted'
  | 'disabled'
  | 'no-content'
  | 'invalid-content'
  | 'not-today'
  | 'busy'
  | 'reconcile-required'
  | 'removed'
  | 'failed'
  | 'retryable'
  | 'superseded'
  | 'refused';

export type PublishResult = {
  dayKey: DayKey;
  status: PublishStatus;
  state: PublicationState | null;
  postId: string | null;
  attemptId: string | null;
  detail: string | null;
  created: boolean;
  duplicates: string[];
};

export type PublishOutcome = { result: PublishResult; publication: PublicationView | null };

export type { ModImportResponse };
