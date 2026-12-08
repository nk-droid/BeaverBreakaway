import { Hono } from 'hono';
import type { Deps } from '../../shared/contracts/platform.ts';
import { Keys } from '../../shared/contracts/storage.ts';
import { dayKeyOf, isDayKey } from '../../shared/contracts/time.ts';
import { resolvePostChallenge } from '../services/session.ts';
import {
  abort,
  bestExpiresAt,
  commit,
  expireAtAbsolute,
  loadChallenge,
  readBest,
  readDayChallengeId,
  readPublishedPostId,
  withTransaction,
} from '../storage/index.ts';
import { fail, handle, parseJson, readBody, requireUser } from './http.ts';

const SHARE_MAX_BYTES = 512;

/** POST /api/share: posts a player's verified daily result directly as a thread comment. */
export const createShareRoutes = (deps: Deps): Hono => {
  const app = new Hono();

  app.post(
    '/api/share',
    handle(async (c) => {
      const { userId, username } = requireUser(deps);
      const raw = await readBody(c, SHARE_MAX_BYTES);
      const body = raw === '' ? {} : parseJson(raw);
      const input = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

      const resolved = await resolvePostChallenge(deps);
      let record = resolved.challenge;
      if (!record && typeof input.challengeId === 'string') {
        const loaded = await loadChallenge(deps, input.challengeId);
        if (loaded.ok) record = loaded.record;
      }
      if (!record) {
        const dayKey = isDayKey(input.dayKey) ? input.dayKey : dayKeyOf(deps.clock.now());
        const cid = await readDayChallengeId(deps, dayKey);
        if (cid) {
          const loaded = await loadChallenge(deps, cid);
          if (loaded.ok) record = loaded.record;
        }
      }
      if (!record) return fail('CHALLENGE_UNAVAILABLE', 'No daily challenge is active for sharing.');
      if (record.voided !== null) return fail('CONFLICT', 'Voided daily challenges cannot be shared.');

      const { manifest } = record;
      const best = await readBest(deps, manifest.dayKey, userId);
      if (!best) return fail('CONFLICT', 'Complete a verified ranked run before sharing.');

      const postId = deps.context().postId ?? (await readPublishedPostId(deps, manifest.dayKey, manifest.challengeId));
      if (!postId) return fail('NOT_FOUND', 'The daily post is not available for comments yet.');

      const claimed = await withTransaction<{ already: boolean }>(deps.redis, [Keys.shared(manifest.dayKey)], async () => {
        const exists = await deps.redis.hGet(Keys.shared(manifest.dayKey), userId);
        if (exists !== undefined) return abort({ already: true });
        return commit({ already: false }, async (tx) => {
          await tx.hSet(Keys.shared(manifest.dayKey), { [userId]: '1' });
          await expireAtAbsolute(tx, Keys.shared(manifest.dayKey), bestExpiresAt(manifest.dayKey));
        });
      });

      if (claimed.status === 'conflict') return fail('VERIFICATION_BUSY', 'Could not share right now. Try again.');
      if (claimed.value.already) return fail('CONFLICT', 'Result already shared to this thread.');

      const who = username ? `u/${username}` : 'A beaver';
      const logs = `${best.score} ${best.score === 1 ? 'log' : 'logs'}`;
      const bridges = best.bridgesBuilt > 0 ? ` · ${best.bridgesBuilt} ${best.bridgesBuilt === 1 ? 'bridge' : 'bridges'}` : '';
      const text = `${who} · Beaver Breakaway · Daily #${manifest.dailyNumber}: ${manifest.title} — ${logs} banked (best haul ${best.bestHaul}${bridges}).`;

      try {
        await deps.reddit.submitComment(postId, text);
      } catch {
        await deps.redis.hDel(Keys.shared(manifest.dayKey), [userId]).catch(() => undefined);
        return fail('STORAGE_UNAVAILABLE', 'Could not post comment right now.');
      }

      return c.json({ posted: true });
    })
  );

  return app;
};
