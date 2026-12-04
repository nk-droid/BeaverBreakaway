/**
 * One colour per live slot, shared by the scene (tints, name tags) and the
 * HUD standings chips, so a beaver and its score always match. Chosen to be
 * told apart on the green field and with common colour-vision differences;
 * names and places are always shown as text too, never colour alone.
 */
const PALETTE = [
  { tint: 0xffd27a, logTint: 0xffe6b0, css: '#b86e00' },
  { tint: 0x9fd0ff, logTint: 0xd3e9ff, css: '#1f5fa8' },
  { tint: 0xffa3a3, logTint: 0xffd2d2, css: '#b3262b' },
  { tint: 0xc9f29a, logTint: 0xe6f8cf, css: '#3f7d1c' },
  { tint: 0xe0b8ff, logTint: 0xf0dcff, css: '#7340b0' },
  { tint: 0x9ff0e3, logTint: 0xd0f8f1, css: '#13786c' },
  { tint: 0xffbfe6, logTint: 0xffe0f2, css: '#b0337f' },
  { tint: 0xd9d9d9, logTint: 0xf0f0f0, css: '#555a60' },
] as const;

export type SlotColour = { tint: number; logTint: number; css: string };

export const slotColour = (slot: number): SlotColour => PALETTE[((slot % PALETTE.length) + PALETTE.length) % PALETTE.length]!;
