/**
 * Friendly stand-in names (D-045): "Mossy Otter", "Brisk Heron". A player
 * whose name is unknown (a logged-out guest, an account whose name can't be
 * looked up, a seat a device hasn't heard about yet) gets one of these
 * instead of a symbol or a raw ID. The same seed gives the same name on
 * every device and on the server.
 *
 * Seeds must already be one-way or public: a SHA-256 of an identity (the
 * server hashes user IDs and loids before they come near this file), or a
 * public match ID and slot. Never pass a raw user ID or loid.
 *
 * Every word is friendly on its own and in every pairing (no insults, no
 * slang, no double meanings), every name fits the 12-character name tag
 * (adjectives up to 6 letters, animals up to 5, one space), and every name
 * has a space, so it can never be mistaken for a Reddit username.
 */

export const NAME_ADJECTIVES = [
  'Mossy', 'Brisk', 'Misty', 'Sunny', 'Merry', 'Amber', 'Brave', 'Bright',
  'Cosy', 'Dewy', 'Jolly', 'Leafy', 'Lucky', 'Maple', 'Noble', 'Plucky',
  'Quick', 'Quiet', 'Snowy', 'Swift', 'Hazel', 'Cedar', 'Birch', 'Breezy',
  'Clover', 'Pebble', 'Gentle', 'Nimble', 'Frosty', 'Golden', 'Starry', 'Rapid',
] as const;

export const NAME_ANIMALS = [
  'Otter', 'Heron', 'Vole', 'Newt', 'Wren', 'Finch', 'Stoat', 'Moose',
  'Robin', 'Crane', 'Egret', 'Mink', 'Hare', 'Lynx', 'Owl', 'Fox',
  'Elk', 'Duck', 'Swan', 'Teal', 'Deer', 'Fawn', 'Bear', 'Lark',
  'Grebe', 'Quail', 'Pika', 'Dove', 'Jay', 'Hawk', 'Tern', 'Bunny',
] as const;

/** The longest generated name; name tags show 12 characters before shortening. */
export const RANDOM_NAME_MAX_CHARS = 12;

/** FNV-1a over UTF-16 code units, then the MurmurHash3 finalizer so every bit depends on every input bit. */
const hash32 = (text: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

/** "Adjective Animal" for a seed: deterministic, 1,024 possible names. */
export const randomName = (seed: string): string => {
  const h = hash32(seed);
  const adjective = NAME_ADJECTIVES[h % NAME_ADJECTIVES.length]!;
  const animal = NAME_ANIMALS[(h >>> 8) % NAME_ANIMALS.length]!;
  return `${adjective} ${animal}`;
};

/**
 * The seed's name, or, when someone in `taken` already has it, the first
 * free name from the same seed's follow-ups. Stable for a given seed and
 * set of names; falls back to the plain name if 16 tries all collide.
 */
export const distinctName = (seed: string, taken: Iterable<string>): string => {
  const used = new Set(taken);
  const first = randomName(seed);
  if (!used.has(first)) return first;
  for (let n = 1; n <= 16; n += 1) {
    const next = randomName(`${seed}#${n}`);
    if (!used.has(next)) return next;
  }
  return first;
};

/** A live seat's stand-in when a device has no name for it: the same on every device (public match ID and slot). */
export const seatName = (matchId: string, slot: number): string => randomName(`seat:${matchId}:${slot}`);
