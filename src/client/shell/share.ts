import type { VerifiedReceipt } from '../../shared/contracts/api.ts';
import type { RunSummary } from '../../shared/contracts/engine.ts';
import { plural } from './format.ts';

/**
 * Share text (POSTING "Social features"). A ranked share is built only from
 * the server's verified receipt and rank; a practice share says practice.
 * Nothing here reads the page URL, share data or any other input, so a
 * forged score in a link can never reach the text or the rankings (R15).
 */

export type ShareContext = {
  title: string;
  dailyNumber: number;
  /** The canonical daily post link, or null when unknown. */
  postUrl: string | null;
};

export type SharePayload = { title: string; text: string };

/** Reddit's short link for a post ID such as t3_abc123. */
export const postUrlFor = (postId: string | null | undefined): string | null => {
  if (!postId || !/^t3_[a-z0-9]+$/i.test(postId)) return null;
  return `https://www.reddit.com/comments/${postId.slice(3)}/`;
};

export const verifiedShare = (
  receipt: VerifiedReceipt,
  standing: { rank: number | null; participants: number } | null,
  context: ShareContext
): SharePayload => {
  const rank = standing?.rank != null && standing.participants > 0 ? ` I'm ranked ${standing.rank} of ${standing.participants}.` : '';
  const best = receipt.improved ? ' New personal best!' : '';
  const bridges = receipt.bridgesBuilt > 0 ? ` and built ${plural(receipt.bridgesBuilt, 'bridge')}` : '';
  const lines = [
    `Beaver Breakaway · Daily #${context.dailyNumber}: ${context.title}`,
    `I banked ${plural(receipt.score, 'log')} (verified)${bridges}.${best}${rank}`,
  ];
  if (context.postUrl) lines.push(context.postUrl);
  return { title: `Beaver Breakaway #${context.dailyNumber}`, text: lines.join('\n') };
};

export const practiceShare = (summary: RunSummary, context: ShareContext): SharePayload => {
  const lines = [
    `Beaver Breakaway · ${context.title} (practice)`,
    `Practice run: ${plural(summary.score, 'log')} banked. Practice isn't ranked.`,
  ];
  if (context.postUrl) lines.push(context.postUrl);
  return { title: 'Beaver Breakaway practice', text: lines.join('\n') };
};
