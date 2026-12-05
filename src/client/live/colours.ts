import { slotLook } from '../game/art/rivals.ts';

/**
 * Each live slot's colour, from the art lane's slot looks
 * (src/client/game/art/rivals.ts), for the DOM around a match: a stripe on
 * a standings chip and a results row, a ring on a lobby seat. It sits
 * beside the player's name and only ties the name to the beaver's hat; the
 * name says who, so nothing rests on colour, and no marker shape stands in
 * for a player (D-044). The mini-map keeps its marker shapes.
 */

/** A style attribute that sets `--slot` to the slot's colour (CSS reads it for stripes and rings). */
export const slotStyle = (slot: number): string => `--slot:${slotLook(slot).color}`;
