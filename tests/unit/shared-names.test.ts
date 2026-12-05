/**
 * Stand-in names (D-045): friendly "Adjective Animal" pairs that fit the
 * 12-character name tag, never read as a Reddit username, contain nothing
 * unkind, and come out the same for the same seed everywhere.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NAME_MAX_CHARS } from '../../src/client/game/art/nametags.ts';
import { LIVE_TOMBSTONE_NAME } from '../../src/server/storage/live.ts';
import { NAME_ADJECTIVES, NAME_ANIMALS, RANDOM_NAME_MAX_CHARS, distinctName, randomName, seatName } from '../../src/shared/names.ts';

const every = NAME_ADJECTIVES.flatMap((adjective) => NAME_ANIMALS.map((animal) => `${adjective} ${animal}`));

/** Words that must never appear in a name, whole or inside a word. */
const UNKIND = [
  'ass', 'tit', 'cock', 'dick', 'fag', 'gay', 'sex', 'slut', 'whore', 'bitch', 'coon', 'nig', 'jap', 'spic', 'kike', 'homo',
  'pussy', 'booby', 'boob', 'horny', 'hairy', 'woody', 'moist', 'nut', 'hump', 'cum', 'poo', 'pee', 'butt', 'damn', 'hell',
  'dumb', 'stupid', 'ugly', 'fat', 'fool', 'idiot', 'loser', 'lazy', 'dirty', 'nasty', 'creep', 'sneak', 'dead', 'kill',
];
/** Animals or words that work as insults on their own ("old bat", "you rat"). */
const INSULTS = new Set(['Rat', 'Pig', 'Cow', 'Bat', 'Loon', 'Shrew', 'Weasel', 'Snake', 'Toad', 'Frog', 'Vixen', 'Coot', 'Slug', 'Worm', 'Beaver', 'Ass', 'Goat', 'Hen', 'Dodo']);

describe('stand-in names', () => {
  it('fit the 12-character name tag: adjectives up to 6 letters, animals up to 5', () => {
    assert.equal(RANDOM_NAME_MAX_CHARS, NAME_MAX_CHARS);
    for (const word of NAME_ADJECTIVES) assert.ok(word.length <= 6 && /^[A-Z][a-z]+$/.test(word), word);
    for (const word of NAME_ANIMALS) assert.ok(word.length <= 5 && /^[A-Z][a-z]+$/.test(word), word);
    for (const name of every) assert.ok([...name].length <= RANDOM_NAME_MAX_CHARS, name);
  });

  it('give 1,024 distinct names, none of which can be a Reddit username or the deleted-player tombstone', () => {
    assert.equal(new Set(NAME_ADJECTIVES).size, 32);
    assert.equal(new Set(NAME_ANIMALS).size, 32);
    assert.equal(new Set(every).size, 1024);
    for (const name of every) {
      assert.ok(!/^[A-Za-z0-9_-]{3,20}$/.test(name), `${name} could be mistaken for a username`);
      assert.notEqual(name, LIVE_TOMBSTONE_NAME);
    }
  });

  it('contain nothing unkind, in any word or pairing', () => {
    for (const word of [...NAME_ADJECTIVES, ...NAME_ANIMALS]) assert.ok(!INSULTS.has(word), word);
    for (const name of every) {
      const lower = name.toLowerCase();
      for (const bad of UNKIND) assert.ok(!lower.includes(bad), `${name} contains "${bad}"`);
    }
  });

  it('are the same for the same seed, and pinned so every device and the server agree', () => {
    assert.equal(randomName('abc'), randomName('abc'));
    assert.deepEqual(
      ['', 'a', 'guest:0123456789abcdef', 'seat:1765368000000-0:3'].map(randomName),
      ['Leafy Jay', 'Swift Duck', 'Cosy Lynx', 'Rapid Wren']
    );
    assert.equal(seatName('1765368000000-0', 3), randomName('seat:1765368000000-0:3'));
  });

  it('use every word across many seeds', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 8192; i += 1) seen.add(randomName(`seed-${i}`));
    const words = new Set([...seen].flatMap((name) => name.split(' ')));
    for (const word of [...NAME_ADJECTIVES, ...NAME_ANIMALS]) assert.ok(words.has(word), word);
    assert.ok(seen.size > 900, `${seen.size} distinct names from 8,192 seeds`);
  });

  it('step aside from names already taken in a room, the same way every time', () => {
    const first = randomName('guest:feed');
    assert.equal(distinctName('guest:feed', []), first);
    const other = distinctName('guest:feed', [first, 'ann']);
    assert.notEqual(other, first);
    assert.equal(distinctName('guest:feed', [first, 'ann']), other, 'stable');
    assert.ok(every.includes(other));
  });
});
