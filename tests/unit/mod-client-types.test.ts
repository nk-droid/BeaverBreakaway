import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as Client from '../../src/client/moderator/types.ts';
import type * as Moderation from '../../src/server/services/moderation.ts';
import type * as Publication from '../../src/server/services/publication.ts';

/**
 * The moderator client cannot import server code, so it mirrors the route
 * response types. This file does not compile if the two drift apart.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const checks: {
  status: Same<Client.ModStatus, Moderation.ModStatus>;
  day: Same<Client.ModDayView, Moderation.ModDayView>;
  queue: Same<Client.ModQueueDay, Moderation.ModQueueDay>;
  summary: Same<Client.ContentSummary, Moderation.ContentSummary>;
  content: Same<Client.ContentView, Moderation.ContentView>;
  audit: Same<Client.ModAuditView, Moderation.ModAuditView>;
  rankings: Same<Client.ModRankingsResponse, Moderation.ModRankingsResponse>;
  approve: Same<Client.ApproveResult, Moderation.ApproveResult>;
  void: Same<Client.VoidResult, Moderation.VoidResult>;
  settings: Same<Client.SettingsResult, Moderation.SettingsResult>;
  moderate: Same<Client.ModerateResult, Moderation.ModerateResult>;
  bundled: Same<Client.BundledImport, Moderation.BundledImport>;
  publish: Same<Client.PublishResult, Publication.PublishResult>;
  publishStatus: Same<Client.PublishStatus, Publication.PublishStatus>;
} = {
  status: true,
  day: true,
  queue: true,
  summary: true,
  content: true,
  audit: true,
  rankings: true,
  approve: true,
  void: true,
  settings: true,
  moderate: true,
  bundled: true,
  publish: true,
  publishStatus: true,
};

describe('A70 moderator client types', () => {
  it('mirror the server response types exactly', () => {
    assert.ok(Object.values(checks).every((same) => same));
  });
});
