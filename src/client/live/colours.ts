import { describeSlot, slotLook, type MarkerShape } from '../game/art/rivals.ts';
import { h } from '../shell/dom.ts';

/**
 * Each live slot's colour and shape, from the art lane's slot looks
 * (src/client/game/art/rivals.ts), for the DOM around a match: lobby
 * names, standings chips and results rows. The shape glyph matches the
 * slot's name tag and mini-map marker, so a beaver never differs by colour
 * alone; names and places are always text as well.
 */

const GLYPHS: Readonly<Record<MarkerShape, string>> = {
  circle: '●',
  square: '■',
  triangle: '▲',
  diamond: '◆',
  star: '★',
  plus: '✚',
  heart: '♥',
  triangleDown: '▼',
};

export type SlotColour = { css: string; ink: string; glyph: string; description: string };

export const slotColour = (slot: number): SlotColour => {
  const look = slotLook(slot);
  return { css: look.color, ink: look.ink, glyph: GLYPHS[look.marker], description: describeSlot(slot) };
};

/** The slot's mark for the DOM: its shape glyph in its colour (decorative; the name says who). */
export const slotMark = (slot: number): HTMLElement => {
  const colour = slotColour(slot);
  return h('span', { class: 'slot-dot', text: colour.glyph, attrs: { style: `--slot:${colour.css}`, 'aria-hidden': 'true' }, data: { slot: String(slot) } });
};
