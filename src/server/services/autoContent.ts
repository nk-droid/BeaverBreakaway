import { buildValidationReport, materialize, parseTemplate, planBatch } from '../../shared/challenges/index.ts';
import { parseManifest } from '../../shared/contracts/manifest.ts';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys, type ContentRecord } from '../../shared/contracts/storage.ts';
import { isoOf, type DayKey } from '../../shared/contracts/time.ts';
import { BUNDLED_TEMPLATES } from '../content/bundledTemplates.ts';
import { abort, commit, setWithExpiry, withTransaction } from '../storage/index.ts';
import { buildAudit, queueAudit } from './audit.ts';
import { contentExpiry, loadPublication } from './publication.ts';

export type AutoApproveOutcome = 'existing' | 'approved' | 'skipped' | 'failed';

/**
 * Ensures an unconfigured day has an approved challenge materialized from
 * the bundled template schedule, so scheduled posting works out of the box
 * without manual moderator import/approval. Never overwrites frozen days or
 * existing queue entries.
 */
export const ensureAutoApprovedDay = async (
  deps: Deps,
  dayKey: DayKey,
  launchDay: DayKey,
  templates: readonly unknown[] = BUNDLED_TEMPLATES
): Promise<AutoApproveOutcome> => {
  if ((await deps.redis.hGet(Keys.dayChallenge(), dayKey)) !== undefined) return 'existing';
  if ((await deps.redis.hGet(Keys.queue(), dayKey)) !== undefined) return 'existing';

  const slot = planBatch({ startDay: dayKey, days: 1, anchorDay: launchDay })[0];
  if (!slot || slot.dailyNumber < 1) return 'skipped';

  let template = null;
  for (const input of templates) {
    const parsed = parseTemplate(input);
    if (parsed.ok && parsed.value.templateId === slot.templateId) {
      template = parsed.value;
      break;
    }
  }
  if (!template) return 'failed';

  const manifest = materialize(template, { dayKey: slot.dayKey, dailyNumber: slot.dailyNumber });
  const parsed = parseManifest(manifest);
  if (!parsed.ok) return 'failed';

  const now = deps.clock.now();
  const report = buildValidationReport(parsed.value, isoOf(now), { invariantStride: 3 });
  if (!report.ok || report.contentHash !== parsed.value.contentHash) return 'failed';

  const hash = parsed.value.contentHash;
  const outcome = await withTransaction<AutoApproveOutcome>(
    deps.redis,
    [Keys.queue(), Keys.dayChallenge(), Keys.publish(dayKey), Keys.content(hash)],
    async () => {
      if ((await deps.redis.hGet(Keys.dayChallenge(), dayKey)) !== undefined) return abort('existing');
      if ((await deps.redis.hGet(Keys.queue(), dayKey)) !== undefined) return abort('existing');
      const publication = (await loadPublication(deps, dayKey)).record;
      if (publication && publication.state !== 'READY' && publication.state !== 'FAILED') return abort('existing');

      const txNow = deps.clock.now();
      const record: ContentRecord = {
        contentHash: hash,
        state: 'APPROVED',
        manifest: parsed.value,
        report,
        importedBy: 'system:auto',
        importedAt: txNow,
        approvedBy: null,
        approvedAt: txNow,
      };
      const audit = buildAudit(deps, {
        actor: 'system:auto',
        action: 'content.approve',
        dayKey,
        reason: `auto-prepared and approved ${parsed.value.challengeId}`,
        detail: `hash=${hash} template=${slot.templateId}`,
      });
      return commit('approved', async (tx) => {
        await setWithExpiry(tx, Keys.content(hash), JSON.stringify(record), contentExpiry(dayKey));
        await tx.zAdd(Keys.contentIndex(), { member: hash, score: txNow });
        await tx.hSet(Keys.queue(), { [dayKey]: hash });
        await queueAudit(tx, audit);
      });
    }
  );
  return outcome.status === 'committed' ? 'approved' : 'existing';
};
