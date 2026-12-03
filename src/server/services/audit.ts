import { createHash } from 'node:crypto';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, Retention, type AuditRecord } from '../../shared/contracts/storage.ts';
import type { DayKey } from '../../shared/contracts/time.ts';
import { commit, decodeJson, setWithExpiry, withTransaction, type TxWriter } from '../storage/index.ts';

/**
 * Owner: A70. The moderator audit trail (POSTING "moderator UI": reason-based
 * audit history). Every privileged mutation writes one AuditRecord:
 * `audit:{id}` with a 90-day absolute expiry, indexed by time in
 * `auditIndex`. The index is bounded by count here and by age in cleanup.
 *
 * Records name only the acting moderator's user ID (or `system:<source>`).
 * They never hold tokens, request bodies or another user's identity: a
 * player is referred to by `playerRef`, a one-way per-day reference that the
 * moderator rankings view shows next to each row.
 */

/** Longest stored reason or detail. */
export const AUDIT_TEXT_MAX = 200;
/** The index keeps at most this many recent records (older ones still expire by TTL). */
export const AUDIT_INDEX_MAX = 500;

export type AuditInput = { actor: string; action: string; dayKey: DayKey | null; reason: string; detail: string };

const bounded = (text: string): string => text.slice(0, AUDIT_TEXT_MAX);

export const buildAudit = (deps: Pick<Deps, 'ids' | 'clock'>, input: AuditInput): AuditRecord => ({
  id: deps.ids.randomId(),
  at: deps.clock.now(),
  actor: input.actor,
  action: input.action,
  dayKey: input.dayKey,
  reason: bounded(input.reason),
  detail: bounded(input.detail),
});

/** Queues an audit record (90-day retention) inside a transaction. */
export const queueAudit = async (tx: TxWriter, record: AuditRecord): Promise<void> => {
  await setWithExpiry(tx, Keys.audit(record.id), JSON.stringify(record), record.at + Retention.auditMs);
  await tx.zAdd(Keys.auditIndex(), { member: record.id, score: record.at });
};

/** Drops the oldest index entries beyond AUDIT_INDEX_MAX. Best effort; records expire on their own. */
export const trimAuditIndex = async (deps: Pick<Deps, 'redis'>): Promise<number> => {
  const count = await deps.redis.zCard(Keys.auditIndex());
  if (count <= AUDIT_INDEX_MAX) return 0;
  const oldest = await deps.redis.zRange(Keys.auditIndex(), 0, count - AUDIT_INDEX_MAX - 1);
  if (oldest.length > 0) await deps.redis.zRem(Keys.auditIndex(), oldest.map(({ member }) => member));
  return oldest.length;
};

/** Writes one audit record on its own (outside another transaction). */
export const recordAudit = async (deps: Deps, input: AuditInput): Promise<AuditRecord> => {
  const record = buildAudit(deps, input);
  const outcome = await withTransaction<AuditRecord>(deps.redis, [Keys.audit(record.id)], async () =>
    commit(record, (tx) => queueAudit(tx, record))
  );
  if (outcome.status !== 'committed') throw new Error('audit write conflicted');
  await trimAuditIndex(deps).catch(() => 0);
  return record;
};

const isAuditRecord = (value: unknown): value is AuditRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    Number.isSafeInteger(v.at) &&
    typeof v.actor === 'string' &&
    typeof v.action === 'string' &&
    (v.dayKey === null || typeof v.dayKey === 'string') &&
    typeof v.reason === 'string' &&
    typeof v.detail === 'string'
  );
};

/** Newest first; expired or corrupt records are skipped. */
export const readRecentAudit = async (deps: Deps, limit: number): Promise<AuditRecord[]> => {
  const ids = await deps.redis.zRange(Keys.auditIndex(), 0, Math.max(0, limit) - 1, { reverse: true });
  if (ids.length === 0) return [];
  const raws = await deps.redis.mGet(ids.map(({ member }) => Keys.audit(member)));
  const records: AuditRecord[] = [];
  raws.forEach((raw) => {
    const record = raw === undefined ? null : decodeJson(deps, raw, 'audit', isAuditRecord);
    if (record) records.push(record);
  });
  return records;
};

/**
 * A stable, one-way reference to a player for one day, so audit records can
 * be matched to the moderator rankings view without storing the player's ID.
 */
export const playerRef = (dayKey: DayKey, userId: string): string =>
  `p-${createHash('sha256').update(`${dayKey}:${userId}`).digest('hex').slice(0, 10)}`;
