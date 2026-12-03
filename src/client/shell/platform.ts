import { context, getWebViewMode, requestExpandedMode, showLoginPrompt } from '@devvit/web/client';
import { parsePostData, type DailyPostData } from '../../shared/contracts/manifest.ts';

/**
 * Reddit client features, each safe to call where the platform is missing
 * (local harness, tests). Identity is never read here for authority; the
 * server decides who the player is.
 */

const attempt = <T>(task: () => T, fallback: T): T => {
  try {
    return task();
  } catch {
    return fallback;
  }
};

/** The post's public daily reference, if this is a daily post. Display only. */
export const postReference = (): DailyPostData | null => attempt(() => parsePostData(context?.postData), null);

export const isExpanded = (): boolean => attempt(() => getWebViewMode() === 'expanded', true);

/**
 * Opens the expanded game view. Must run inside the handler of a trusted
 * click; falls back to plain navigation when the platform refuses.
 */
export const openExpanded = (event: MouseEvent, entry: 'game' = 'game'): void => {
  try {
    requestExpandedMode(event, entry);
  } catch {
    window.location.href = 'game.html';
  }
};

/** Reddit's sign-in prompt, only on an explicit player action. */
export const promptSignIn = (): void => {
  attempt(() => showLoginPrompt(), undefined);
};
