import type { PublicationState } from '../../shared/contracts/api.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, type PostRecord, type PublicationRecord, type Settings } from '../../shared/contracts/storage.ts';
import { dayKeyOf, type DayKey } from '../../shared/contracts/time.ts';
import { abort, commit, isSettings, readPost, withTransaction } from '../storage/index.ts';
import { buildAudit, queueAudit } from './audit.ts';
import {
  loadPublication,
  postExpiry,
  publishExpiry,
  putJson,
  retryCreate,
  type ModeratorActor,
  type PublishResult,
} from './publication.ts';

/**
 * Owner: A50. Installation lifecycle (POSTING_AND_OPERATIONS.md
 * "Initialization and settings") and canonical-post removal.
 *
 * Install and upgrade share one idempotent initializer: settings are created
 * once with publishing disabled, an existing current-version record is never
 * rewritten, and only known older schema versions are migrated. Nothing else
 * (launch day, publication records, scores, jobs) is touched.
 */

export const SETTINGS_SCHEMA_VERSION = 1;

export const defaultSettings = (now: number): Settings => ({
  schemaVersion: 1,
  publishingEnabled: true,
  launchDay: dayKeyOf(now),
  initializedAt: now,
});

/** Migration from a known older settings schema version to the current one. */
export type SettingsMigration = (old: Record<string, unknown>) => Settings | null;

/** v1 is the first schema, so no migrations exist yet. Add one per retired version. */
export const SETTINGS_MIGRATIONS: Readonly<Record<number, SettingsMigration>> = {};

export type InitOutcome =
  /** First installation: default settings written (publishing disabled). */
  | 'created'
  /** Current-version settings already present; left exactly as they were. */
  | 'kept'
  /** A known older version was migrated, preserving its values. */
  | 'migrated'
  /** An unknown schema version (e.g. after a rollback); left untouched. */
  | 'unsupported'
  /** Present but unreadable; left untouched for a moderator to resolve. */
  | 'unreadable';

export type InitResult = { outcome: InitOutcome; schemaVersion: number | null };

const versionOf = (raw: string): { value: Record<string, unknown> | null; version: number | null } => {
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { value: null, version: null };
    const record = value as Record<string, unknown>;
    return { value: record, version: Number.isSafeInteger(record.schemaVersion) ? (record.schemaVersion as number) : null };
  } catch {
    return { value: null, version: null };
  }
};

/** Runs on every install and upgrade trigger; safe to repeat (P10). */
export const initializeInstallation = async (
  deps: Deps,
  migrations: Readonly<Record<number, SettingsMigration>> = SETTINGS_MIGRATIONS
): Promise<InitResult> => {
  const raw = await deps.redis.get(Keys.settings());
  if (raw === undefined) {
    const created = await deps.redis.set(Keys.settings(), JSON.stringify(defaultSettings(deps.clock.now())), { nx: true });
    // Losing the NX race means a concurrent trigger initialized it first.
    return { outcome: created ? 'created' : 'kept', schemaVersion: SETTINGS_SCHEMA_VERSION };
  }
  const { value, version } = versionOf(raw);
  if (isSettings(value)) {
    if (!value.publishingEnabled && value.launchDay === null) {
      const migrated: Settings = {
        ...value,
        publishingEnabled: true,
        launchDay: dayKeyOf(deps.clock.now()),
      };
      const outcome = await withTransaction<InitOutcome>(deps.redis, [Keys.settings()], async () => {
        if ((await deps.redis.get(Keys.settings())) !== raw) return abort('kept');
        return commit('migrated', (tx) => tx.set(Keys.settings(), JSON.stringify(migrated)));
      });
      if (outcome.status === 'conflict') return { outcome: 'kept', schemaVersion: SETTINGS_SCHEMA_VERSION };
      return { outcome: outcome.value, schemaVersion: SETTINGS_SCHEMA_VERSION };
    }
    return { outcome: 'kept', schemaVersion: SETTINGS_SCHEMA_VERSION };
  }

  const migrate = version !== null && version !== SETTINGS_SCHEMA_VERSION ? migrations[version] : undefined;
  if (!value || !migrate) {
    const unreadable = version === null || version === SETTINGS_SCHEMA_VERSION;
    return { outcome: unreadable ? 'unreadable' : 'unsupported', schemaVersion: version };
  }
  const next = migrate(value);
  if (!next || !isSettings(next)) return { outcome: 'unsupported', schemaVersion: version };
  const outcome = await withTransaction<InitOutcome>(deps.redis, [Keys.settings()], async () => {
    // Only the exact record that was read is migrated.
    if ((await deps.redis.get(Keys.settings())) !== raw) return abort('kept');
    return commit('migrated', (tx) => tx.set(Keys.settings(), JSON.stringify(next)));
  });
  if (outcome.status === 'conflict') return { outcome: 'kept', schemaVersion: version };
  return { outcome: outcome.value, schemaVersion: outcome.value === 'migrated' ? SETTINGS_SCHEMA_VERSION : version };
};

// ---------------------------------------------------------------- removal

export type RemovalSource = 'post-delete' | 'mod-action';

export type RemovalResult = {
  status: 'marked' | 'already' | 'not-ours';
  postId: string | null;
  dayKey: DayKey | null;
  canonical: boolean;
  publicationState: PublicationState | null;
};

const POST_ID = /^t3_[A-Za-z0-9]{1,40}$/;

/** Trigger payloads carry `t3_…` (base-36) IDs; accept a bare ID too. Anything else is not a post. */
export const normalizePostId = (id: unknown): string | null => {
  if (typeof id !== 'string') return null;
  const full = id.startsWith('t3_') ? id : `t3_${id}`;
  return POST_ID.test(full) ? full : null;
};

/** Mod actions that take a post down. */
export const REMOVAL_ACTIONS: ReadonlySet<string> = new Set(['removelink', 'spamlink']);

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The removed post from an onModAction payload, or null for any other action. */
export const removedPostFromModAction = (body: unknown): string | null => {
  if (!isObj(body) || typeof body.action !== 'string' || !REMOVAL_ACTIONS.has(body.action)) return null;
  return isObj(body.targetPost) ? normalizePostId(body.targetPost.id) : null;
};

/** The deleted post from an onPostDelete payload. */
export const deletedPostFromTrigger = (body: unknown): string | null =>
  isObj(body) ? normalizePostId(body.postId) : null;

/**
 * A daily post was deleted or removed. Marks its PostRecord removed and, for
 * the canonical post, the day REMOVED, which stops automatic recreation
 * (P09). Repeated events are no-ops. A post this app never recorded is left
 * to reconciliation, which treats a removed match as REMOVED.
 */
export const markPostRemoved = async (
  deps: Deps,
  input: { postId: string; source: RemovalSource }
): Promise<RemovalResult> => {
  const postId = normalizePostId(input.postId);
  const empty: RemovalResult = { status: 'not-ours', postId, dayKey: null, canonical: false, publicationState: null };
  if (!postId) return empty;
  const known = await readPost(deps, postId);
  if (!known) return empty;
  const dayKey = known.dayKey;

  type Seen = { post: PostRecord | null; publication: PublicationRecord | null };
  const outcome = await withTransaction<Seen>(deps.redis, [Keys.post(postId), Keys.publish(dayKey)], async () => {
    const now = deps.clock.now();
    const post = await readPost(deps, postId);
    const publication = (await loadPublication(deps, dayKey)).record;
    if (!post) return abort({ post, publication });
    const markPost = post.removedAt === null;
    const markDay = publication !== null && publication.state === 'PUBLISHED' && publication.postId === postId;
    if (!markPost && !markDay) return abort({ post, publication });
    const nextPost: PostRecord = markPost ? { ...post, removedAt: now } : post;
    const nextDay: PublicationRecord | null =
      markDay && publication
        ? { ...publication, state: 'REMOVED', lastTransitionAt: now, error: `POST_REMOVED: ${input.source}` }
        : publication;
    const audit = markDay
      ? buildAudit(deps, {
          actor: `system:${input.source}`,
          action: 'publication.removed',
          dayKey,
          reason: 'canonical post removed or deleted; automatic recreation stopped',
          detail: `post=${postId}`,
        })
      : null;
    return commit({ post: nextPost, publication: nextDay }, async (tx) => {
      if (markPost) await putJson(tx, Keys.post(postId), nextPost, postExpiry(dayKey));
      if (markDay && nextDay) await putJson(tx, Keys.publish(dayKey), nextDay, publishExpiry(dayKey));
      if (audit) await queueAudit(tx, audit);
    });
  });
  if (outcome.status === 'conflict') throw new Error('post removal conflicted repeatedly');
  const { post, publication } = outcome.value;
  return {
    status: outcome.status === 'committed' ? 'marked' : 'already',
    postId,
    dayKey,
    canonical: post?.canonical ?? false,
    publicationState: publication?.state ?? null,
  };
};

/**
 * Moderator-authorized replacement of a removed canonical post: the same
 * frozen challenge, a new canonical post, the removed one kept as a
 * non-canonical record, and an audit entry (via retryCreate).
 */
export const replaceRemovedPost = async (
  deps: Deps,
  input: { dayKey: DayKey; actor: ModeratorActor }
): Promise<PublishResult> => {
  const { record } = await loadPublication(deps, input.dayKey);
  if (record?.state !== 'REMOVED') {
    return {
      dayKey: input.dayKey,
      status: 'refused',
      state: record?.state ?? null,
      postId: record?.postId ?? null,
      attemptId: record?.attemptId ?? null,
      detail: 'NOT_REMOVED',
      created: false,
      duplicates: record?.duplicates ?? [],
    };
  }
  return retryCreate(deps, input);
};
