export type WhoAmI = {
  serverNow: string;
  subredditName: string | null;
  postId: string | null;
  postData: unknown;
  signedIn: boolean;
  username: string | null;
  hasLoid: boolean;
  isModerator: boolean;
  appVersion: string;
};

export const fetchWhoAmI = async (): Promise<WhoAmI | string> => {
  try {
    const response = await fetch('/api/spike/whoami');
    if (!response.ok) return `HTTP ${response.status}`;
    return (await response.json()) as WhoAmI;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

export const describe = (who: WhoAmI | string): string =>
  typeof who === 'string'
    ? `Server unreachable: ${who}`
    : [
        `r/${who.subredditName ?? '?'} · post ${who.postId ?? 'none'} · v${who.appVersion}`,
        who.signedIn ? `Signed in as u/${who.username}${who.isModerator ? ' (moderator)' : ''}` : `Logged out${who.hasLoid ? ' (has loid)' : ''}`,
        `Server time ${who.serverNow}`,
      ].join('\n');
