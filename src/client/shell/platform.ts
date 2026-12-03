import { context, getWebViewMode, navigateToPost, requestExpandedMode, showLoginPrompt, showShareSheet } from '@devvit/web/client';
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

/** The current post's ID (for share links), display only. */
export const currentPostId = (): string | null => attempt(() => context?.postId ?? null, null);

/** Opens a post (an archived day's own daily post). */
export const openPost = (postId: string): boolean =>
  attempt(() => {
    navigateToPost(postId as `t3_${string}`);
    return true;
  }, false);

/** Reddit's native share sheet; call only from a click handler. */
export const shareSheet = async (title: string, text: string): Promise<boolean> => {
  try {
    await showShareSheet({ title, text });
    return true;
  } catch {
    return false;
  }
};

/** Copies text, falling back to a hidden textarea when the clipboard API is blocked in the frame. */
export const copyText = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = attempt(() => document.execCommand('copy'), false);
    area.remove();
    return copied;
  }
};

/** Reddit's sign-in prompt, only on an explicit player action. */
export const promptSignIn = (): void => {
  attempt(() => showLoginPrompt(), undefined);
};
