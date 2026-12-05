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

/**
 * A logged-out visitor on a post where ranked play is open: they can race
 * live as a guest, scored in the race but never ranked (D-046).
 */
export const guestRace = (boot: BootstrapResponse): boolean => {
  const availability = rankedAvailability(boot);
  return !availability.ranked && availability.reason === 'signed-out';
};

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

/** One status chip: an icon, a glance-sized value and the sentence a screen reader hears. */
export type StatusChip = {
  icon: 'users' | 'star' | 'medal' | 'flame' | 'hourglass' | 'flag' | 'alert' | 'lock' | 'clock';
  value: string;
  said: string;
  tone: 'plain' | 'gold' | 'moss' | 'river' | 'danger';
};

/**
 * The competition status as chips (the launch card and screen): the same
 * facts as `statusLine`, each a number or a word with an icon. Never a
 * percentile; the rank is always "r/n" with the participant count.
 */
export const statusChips = (boot: BootstrapResponse, nowMs: number, options: { streak?: boolean } = {}): StatusChip[] => {
  const challenge = boot.challenge;
  if (!challenge) return [];
  const competition = challenge.competition;
  const n = competition.participants;
  const players: StatusChip = {
    icon: 'users',
    value: String(n),
    said: n > 0 ? `${plural(n, 'player')} today` : 'No one has banked yet today',
    tone: 'plain',
  };
  switch (competition.state) {
    case 'SCHEDULED': {
      const opens = parseIso(competition.opensAt);
      return [
        {
          icon: 'hourglass',
          value: opens === null ? 'Soon' : `Opens ${formatDuration(opens - nowMs)}`,
          said: opens === null ? 'Ranked play opens soon' : `Ranked play opens in ${formatDuration(opens - nowMs)}`,
          tone: 'river',
        },
      ];
    }
    case 'OPEN': {
      const chips: StatusChip[] = [];
      const availability = rankedAvailability(boot);
      const { best, rank, streak } = boot.player;
      if (availability.ranked && best !== null) {
        chips.push({ icon: 'star', value: String(best), said: `Your best: ${plural(best, 'log')}`, tone: 'gold' });
        if (rank !== null && n > 0) chips.push({ icon: 'medal', value: `${rank}/${n}`, said: `Rank ${rank} of ${n}`, tone: 'plain' });
        else chips.push(players);
      } else {
        chips.push(players);
      }
      if (options.streak && streak && streak.current > 0) {
        chips.push({ icon: 'flame', value: String(streak.current), said: `Streak: ${plural(streak.current, 'day')}`, tone: 'plain' });
      }
      if (!availability.ranked && availability.reason === 'not-canonical') {
        chips.push({ icon: 'alert', value: 'Not today’s post', said: "This isn't today's official post", tone: 'danger' });
      } else if (!availability.ranked && availability.reason === 'feature-off') {
        chips.push({ icon: 'lock', value: 'Ranked off', said: 'Ranked play is off for this post', tone: 'danger' });
      }
      if (competition.lateStart) chips.push({ icon: 'clock', value: 'Late start', said: 'Started late today', tone: 'plain' });
      return chips;
    }
    case 'GRACE':
      return [{ icon: 'hourglass', value: 'Closing', said: 'Day closed. Final runs are being verified', tone: 'river' }];
    case 'FINAL':
      return [
        { icon: 'flag', value: 'Final', said: 'Final results', tone: 'river' },
        { ...players, said: `${plural(n, 'player')} ranked on this day` },
      ];
    case 'VOID':
      return [
        {
          icon: 'alert',
          value: 'Void',
          said: competition.voidReason ? `Day void, not ranked: ${competition.voidReason}` : 'Day void: it does not count for rankings',
          tone: 'danger',
        },
      ];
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
  switch (reason) {
    case 'NO_CHALLENGE':
      return { title: 'Today’s river isn’t out yet', detail: 'Warm up while you wait.', retry: false };
    case 'NOT_CANONICAL':
      return { title: 'This isn’t today’s daily post', detail: message, retry: false };
    case 'STORAGE_UNAVAILABLE':
      return { title: 'Couldn’t load the river', detail: message, retry: true };
    case 'MANIFEST_MISSING':
      return { title: 'This river isn’t ready', detail: message, retry: true };
    default:
      return { title: 'This challenge can’t be played', detail: message, retry: false };
  }
};

/** The launch button's main label. */
/**
 * A name for a tight spot (compact live chips, D-044): the first word of a
 * name with several ("Mossy Otter" → "Mossy", "Maple bot" → "Maple") when
 * it is short, otherwise the first characters and an ellipsis. Never empty
 * for a non-empty name; the full name stays in the chip's label and tooltip.
 */
export const shortName = (name: string, max = 7): string => {
  const clean = name.trim();
  const chars = [...clean];
  const first = clean.split(/\s+/)[0] ?? '';
  if (first.length > 0 && first.length < clean.length && [...first].length <= max) return first;
  return chars.length <= max ? clean : `${chars.slice(0, max - 1).join('')}…`;
};

export const playLabel = (boot: BootstrapResponse | null): string => {
  if (!boot?.challenge) return 'Play';
  // A logged-out visitor can race live as a guest (D-046): the card opens the launch screen to choose.
  if (guestRace(boot)) return 'Play';
  if (!rankedAvailability(boot).ranked) return 'Practice';
  return boot.player.best !== null ? 'Beat your best' : 'Play';
};
