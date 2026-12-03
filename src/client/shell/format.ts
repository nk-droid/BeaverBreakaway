import type { BootstrapResponse, CompetitionStatus } from '../../shared/contracts/api.ts';
import { dayStartMs, isDayKey, parseIso, type DayKey } from '../../shared/contracts/time.ts';

/** Pure text helpers shared by the launch card and the expanded shell. */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** "5h 02m", "12m 05s", "45s"; "now" at or below zero. */
export const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const total = Math.ceil(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${pad2(minutes)}m`;
  if (minutes > 0) return `${minutes}m ${pad2(seconds)}s`;
  return `${seconds}s`;
};

/** "Thu 4 Dec" for a UTC day key (the competition day, not the viewer's local date). */
export const formatDay = (day: DayKey): string => {
  if (!isDayKey(day)) return day;
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
    new Date(dayStartMs(day))
  );
};

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export type PlayMode = 'ranked' | 'practice';

/** Why ranked play is or is not offered on this post right now. */
export type RankedAvailability =
  | { ranked: true }
  | { ranked: false; reason: 'signed-out' | 'not-open' | 'not-canonical' | 'unavailable' | 'feature-off' };

export const rankedAvailability = (boot: BootstrapResponse): RankedAvailability => {
  if (!boot.challenge) return { ranked: false, reason: 'unavailable' };
  if (boot.challenge.competition.state !== 'OPEN') return { ranked: false, reason: 'not-open' };
  if (boot.post && !boot.post.canonical) return { ranked: false, reason: 'not-canonical' };
  if (!boot.features.ranked) return { ranked: false, reason: 'feature-off' };
  if (!boot.player.signedIn) return { ranked: false, reason: 'signed-out' };
  return { ranked: true };
};

export type StatusLine = {
  mode: PlayMode;
  /** Short state, e.g. "Ranked · Open". Always text, never colour alone. */
  headline: string;
  /** Second line: participants, closing, why practice. */
  detail: string;
  tone: 'open' | 'closing' | 'final' | 'void' | 'scheduled' | 'unavailable';
};

const participantsText = (competition: CompetitionStatus): string =>
  competition.participants > 0 ? `${plural(competition.participants, 'player')} today` : 'No one has banked yet today';

/** The competition status shown on the launch card. No percentiles, no invented opponents. */
export const statusLine = (boot: BootstrapResponse, nowMs: number): StatusLine => {
  const challenge = boot.challenge;
  if (!challenge) {
    return {
      mode: 'practice',
      headline: 'Unavailable',
      detail: boot.unavailable?.message ?? 'This challenge cannot be played right now.',
      tone: 'unavailable',
    };
  }
  const competition = challenge.competition;
  const availability = rankedAvailability(boot);
  switch (competition.state) {
    case 'SCHEDULED': {
      const opens = parseIso(competition.opensAt);
      return {
        mode: 'practice',
        headline: 'Practice · Not open yet',
        detail: opens === null ? 'Ranked play opens soon.' : `Ranked play opens in ${formatDuration(opens - nowMs)}.`,
        tone: 'scheduled',
      };
    }
    case 'OPEN': {
      const late = competition.lateStart ? ' Started late today.' : '';
      if (availability.ranked) {
        const { best, rank } = boot.player;
        const standing =
          best !== null
            ? `Your best: ${plural(best, 'log')}${rank !== null && competition.participants > 0 ? ` · rank ${rank} of ${competition.participants}` : ''}.`
            : `${participantsText(competition)}.`;
        return { mode: 'ranked', headline: 'Ranked · Open', detail: `${standing}${late}`, tone: 'open' };
      }
      // Signed-out players get the participant count; the card offers sign-in as a button.
      const why =
        availability.reason === 'signed-out'
          ? ''
          : availability.reason === 'not-canonical'
            ? "This isn't today's official post. "
            : 'Ranked play is off for this post. ';
      return { mode: 'practice', headline: 'Practice · Ranked is open', detail: `${why}${participantsText(competition)}.`, tone: 'open' };
    }
    case 'GRACE':
      return {
        mode: 'practice',
        headline: 'Practice · Day closed',
        detail: 'Final runs are being verified. Results settle in a moment.',
        tone: 'closing',
      };
    case 'FINAL':
      return {
        mode: 'practice',
        headline: 'Practice · Final results',
        detail: `${plural(competition.participants, 'player')} ranked on this day.`,
        tone: 'final',
      };
    case 'VOID':
      return {
        mode: 'practice',
        headline: 'Practice · Day void',
        detail: competition.voidReason ? `Not ranked: ${competition.voidReason}` : 'This day does not count for rankings.',
        tone: 'void',
      };
  }
};

/**
 * Copy for a post with no playable daily (the probe post, any other app
 * post, or a day that can't load). Never mentions ranked play; the way
 * forward is always practice.
 */
export const noDailyCopy = (boot: BootstrapResponse): { title: string; detail: string; retry: boolean } => {
  const reason = boot.unavailable?.reason ?? 'NO_CHALLENGE';
  const message = boot.unavailable?.message ?? 'This post has no daily challenge.';
  const practice = boot.practiceAlternative
    ? ` You can practice “${boot.practiceAlternative.title}” from ${formatDay(boot.practiceAlternative.dayKey)}, or the training river.`
    : ' Practice on the training river while you wait.';
  switch (reason) {
    case 'NO_CHALLENGE':
      return { title: 'Today’s river isn’t out yet', detail: `This post has no daily challenge yet.${practice}`, retry: false };
    case 'NOT_CANONICAL':
      return { title: 'This isn’t today’s daily post', detail: `${message}${practice}`, retry: false };
    case 'STORAGE_UNAVAILABLE':
      return { title: 'Couldn’t load the river', detail: `${message}${practice}`, retry: true };
    case 'MANIFEST_MISSING':
      return { title: 'This river isn’t ready', detail: `${message}${practice}`, retry: true };
    default:
      return { title: 'This challenge can’t be played', detail: `${message}${practice}`, retry: false };
  }
};

/** The launch button's main label. */
export const playLabel = (boot: BootstrapResponse | null): string => {
  if (!boot?.challenge) return 'Play';
  if (!rankedAvailability(boot).ranked) return 'Practice';
  return boot.player.best !== null ? 'Beat your best' : "Play today's run";
};
