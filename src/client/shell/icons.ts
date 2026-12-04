/**
 * Hand-authored inline SVG icons (24 x 24, stroked in currentColor) and the
 * beaver mark. Inline so the feed card needs no extra requests. An icon
 * always comes with a short visible word or number, or an accessible name
 * of its own; colour is never the only signal.
 */

const stroke = (body: string): string =>
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false">${body}</svg>`;

export const ICONS = {
  trophy: stroke('<path d="M8 21h8M12 17v4"/><path d="M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 6h3a3.5 3.5 0 0 1-3.6 4M7 6H4a3.5 3.5 0 0 0 3.6 4"/>'),
  leaf: stroke('<path d="M5 19C5 11 10 5 20 4c-1 10-7 15-15 15z"/><path d="M5 19l8-8"/>'),
  soundOn: stroke('<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
  soundOff: stroke('<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>'),
  help: stroke('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.4"/><path d="M12 17h.01"/>'),
  sliders: stroke('<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>'),
  play: '<svg viewBox="0 0 24 24" width="24" height="24" focusable="false"><path d="M8 5.2v13.6a1 1 0 0 0 1.5.86l10.6-6.8a1 1 0 0 0 0-1.72L9.5 4.34A1 1 0 0 0 8 5.2z" fill="currentColor"/></svg>',
  clock: stroke('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>'),
  users: stroke('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>'),
  podium: stroke('<path d="M3 20h18"/><path d="M5 20v-6h4.5v6M9.5 20V8h5v12M14.5 20v-9H19v9"/>'),
  back: stroke('<path d="M19 12H5M11 6l-6 6 6 6"/>'),
  refresh: stroke('<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v5h-5"/>'),
  alert: stroke('<path d="M10.3 4.2L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17.5h.01"/>'),
  signIn: stroke('<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="M3 12h11M10 8l4 4-4 4"/>'),
  close: stroke('<path d="M6 6l12 12M18 6L6 18"/>'),
  log: stroke('<path d="M18 7.5H6.5a4.5 4.5 0 0 0 0 9H18"/><ellipse cx="18" cy="12" rx="3" ry="4.5"/><path d="M18 11v2"/>'),
  lodge: stroke('<path d="M2.5 11.5L12 4l9.5 7.5"/><path d="M5 10v10h14V10"/><path d="M10 20v-5h4v5"/>'),
  bridge: stroke('<path d="M2 17h20"/><path d="M3.5 17c2.5-6 14.5-6 17 0"/><path d="M8 17v-3.6M12 17v-4.6M16 17v-3.6"/>'),
  calendar: stroke('<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'),
  motion: stroke('<path d="M3 12h3.5l2.5-6 4 12 2.5-6H21"/>'),
  check: stroke('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  lock: stroke('<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>'),
  pause: stroke('<path d="M9 5v14M15 5v14"/>'),
  flag: stroke('<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>'),
  keyboard: stroke('<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
  flame: stroke('<path d="M12 3c.8 3 4.5 5.2 4.5 9.6A4.5 4.5 0 0 1 12 17a4.5 4.5 0 0 1-4.5-4.4c0-2 1-3.4 2.2-4.4.1 1.8 1 2.8 2 3.1.2-2.9-.6-5.6.3-8.3z"/><path d="M8 21h8"/>'),
  share: stroke('<path d="M12 3v12M7.5 7.5 12 3l4.5 4.5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>'),
  copy: stroke('<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>'),
  star: stroke('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>'),
  hand: stroke('<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12"/><path d="M11 11.5V4.5a1.5 1.5 0 0 1 3 0V12M14 11.5V6a1.5 1.5 0 0 1 3 0v7"/><path d="M17 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.6a6 6 0 0 1-4.7-2.3L4.4 15.6a1.6 1.6 0 0 1 2.4-2.1L8 14.8"/>'),
  medal: stroke('<path d="M8.5 10.2 5.5 3h4.2l2.3 5.2M15.5 10.2 18.5 3h-4.2L12 8.2"/><circle cx="12" cy="15" r="6"/><path d="M12 12.2v5.6"/>'),
  info: stroke('<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6h.01"/>'),
  hourglass: stroke('<path d="M6 3h12M6 21h12"/><path d="M7.5 3v2.6a4.5 4.5 0 0 0 2 3.7L12 11l2.5-1.7a4.5 4.5 0 0 0 2-3.7V3M7.5 21v-2.6a4.5 4.5 0 0 1 2-3.7L12 13l2.5 1.7a4.5 4.5 0 0 1 2 3.7V21"/>'),
  signal: stroke('<path d="M2.5 9.2a13.5 13.5 0 0 1 19 0M5.6 12.6a9 9 0 0 1 12.8 0M8.7 16a4.6 4.6 0 0 1 6.6 0"/><path d="M12 19.6h.01"/>'),
  bump: stroke('<path d="M12 2.8l1.9 4.5 4.6-1.6-1.6 4.6 4.5 1.7-4.5 1.7 1.6 4.6-4.6-1.6-1.9 4.5-1.9-4.5-4.6 1.6 1.6-4.6L2.6 12l4.5-1.7-1.6-4.6 4.6 1.6z"/>'),
  offline: stroke('<path d="M7.3 18.5h10.2a3.6 3.6 0 0 0 .8-7.1 6.2 6.2 0 0 0-9.1-3.6M6.2 9.6A4.6 4.6 0 0 0 7.3 18.5"/><path d="M3.5 3.5l17 17"/>'),
  hammer: stroke('<path d="M13.6 4.2 19.8 10.4 17.6 12.6 11.4 6.4z"/><path d="M11.4 6.4 9.6 4.6l2.2-2.2 1.8 1.8M15.6 10.6 5.2 21 3 18.8 13.4 8.4"/>'),
  user: stroke('<circle cx="12" cy="8" r="4"/><path d="M4.5 21a7.5 7.5 0 0 1 15 0"/>'),
  device: stroke('<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>'),
  still: stroke('<path d="M3 12h18"/><circle cx="12" cy="12" r="2.5"/>'),
  joystick: stroke('<circle cx="12" cy="8" r="3.5"/><path d="M12 11.5V16"/><path d="M4.5 17.5c0-1.4 3.4-2.5 7.5-2.5s7.5 1.1 7.5 2.5-3.4 3-7.5 3-7.5-1.6-7.5-3z"/>'),
  dpad: stroke('<path d="M9 3.5h6V9h5.5v6H15v5.5H9V15H3.5V9H9z"/><path d="M12 6.5v1M12 16.5v1M6.5 12h1M16.5 12h1"/>'),
  door: stroke('<path d="M14 3H6v18h8"/><path d="M10 12h11M17 8l4 4-4 4"/><path d="M10.5 12h.01"/>'),
  /** The beaver mark: a friendly, readable head silhouette in lodge colours. */
  beaver:
    '<svg viewBox="0 0 64 64" width="64" height="64" focusable="false">' +
    '<circle cx="15" cy="15" r="7.5" fill="#5e3a1f"/><circle cx="49" cy="15" r="7.5" fill="#5e3a1f"/>' +
    '<circle cx="15" cy="15" r="3.6" fill="#d9a066"/><circle cx="49" cy="15" r="3.6" fill="#d9a066"/>' +
    '<path d="M32 9c13 0 23 9 23 22 0 14-10 25-23 25S9 45 9 31C9 18 19 9 32 9z" fill="#8a5a32"/>' +
    '<path d="M32 13c10 0 17 7 18 16-5-4-11-5-18-5s-13 1-18 5c1-9 8-16 18-16z" fill="#a06a3c" opacity=".55"/>' +
    '<ellipse cx="32" cy="42" rx="14" ry="11" fill="#e3b27a"/>' +
    '<circle cx="23" cy="28" r="3.4" fill="#2b1a0e"/><circle cx="41" cy="28" r="3.4" fill="#2b1a0e"/>' +
    '<circle cx="24.2" cy="26.8" r="1.1" fill="#fff6e3"/><circle cx="42.2" cy="26.8" r="1.1" fill="#fff6e3"/>' +
    '<path d="M26.5 35.5c0-2 2.5-3 5.5-3s5.5 1 5.5 3-2.5 3.8-5.5 3.8-5.5-1.8-5.5-3.8z" fill="#2b1a0e"/>' +
    '<path d="M28 41h8v6.5a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 28 47.5z" fill="#fff6e3" stroke="#2b1a0e" stroke-width="1.2"/>' +
    '<path d="M32 41v8" stroke="#2b1a0e" stroke-width="1.2"/>' +
    '</svg>',
} as const;

export type IconName = keyof typeof ICONS;
