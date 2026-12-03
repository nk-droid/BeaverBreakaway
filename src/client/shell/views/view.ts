/** A rendered screen: its element, what to focus on arrival, and cleanup. */
export type View = {
  el: HTMLElement;
  /** Receives focus after the screen mounts (keyboard and screen readers land here). */
  focus?: HTMLElement | null;
  destroy?(): void;
};

/** Standard page frame for non-play screens: a centred, scroll-free panel. */
export const pageClass = (name: string): string => `page page-${name}`;
