/**
 * Small DOM motion helpers: a number that pops when it changes, and a
 * counter that ticks up to its new value instead of snapping. Both honour
 * reduced motion (the in-game setting on <html data-motion>, else the
 * system preference) by changing the text at once with no animation.
 */

export const still = (): boolean => {
  const motion = globalThis.document?.documentElement.dataset.motion;
  if (motion === 'reduce') return true;
  if (motion === 'full') return false;
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
};

/** A quick scale pop (a little past full size, then back). */
export const pop = (el: HTMLElement, scale = 1.22, ms = 360): void => {
  if (still() || typeof el.animate !== 'function') return;
  el.animate([{ transform: 'scale(1)' }, { transform: `scale(${scale})`, offset: 0.35 }, { transform: 'scale(1)' }], {
    duration: ms,
    easing: 'cubic-bezier(0.34, 1.5, 0.64, 1)',
  });
};

/** A big number arriving (the countdown): drops in from larger and fainter. */
export const dropIn = (el: HTMLElement): void => {
  if (still() || typeof el.animate !== 'function') return;
  el.animate(
    [
      { transform: 'scale(1.45)', opacity: 0.2 },
      { transform: 'scale(1)', opacity: 1 },
    ],
    { duration: 380, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' }
  );
};

/**
 * Shows whole numbers in `el`, ticking up to each new value over a moment
 * (ease-out) and popping as it lands. Going down, a hidden page or reduced
 * motion show the value at once.
 */
export const counter = (el: HTMLElement, format: (n: number) => string = String): ((value: number) => void) => {
  let shown: number | null = null;
  let frame = 0;
  const put = (n: number): void => {
    const text = format(n);
    if (el.textContent !== text) el.textContent = text;
  };
  return (value) => {
    if (shown === value) return;
    cancelAnimationFrame(frame);
    const from = shown;
    shown = value;
    if (from === null || value < from || still() || document.hidden) {
      put(value);
      return;
    }
    const start = performance.now();
    const duration = Math.min(650, 240 + (value - from) * 45);
    pop(el);
    const step = (now: number): void => {
      const t = Math.min(1, (now - start) / duration);
      const e = 1 - (1 - t) ** 3;
      put(Math.round(from + (value - from) * e));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
};
