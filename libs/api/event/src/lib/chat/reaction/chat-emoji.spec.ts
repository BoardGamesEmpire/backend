import { canonicalEmoji } from './chat-emoji';

// A reaction is stored in one form, so `❤` and `❤️` are one reaction, whichever
// was added and whichever is removed (#1548). Code points are written as escapes
// where the difference between two inputs is invisible.
describe('canonicalEmoji (#1548)', () => {
  it.each([
    ['a plain emoji', '👍'],
    ['one with a skin tone', '👍🏽'],
    ['a family joined by zero-width joiners', '👨‍👩‍👧'],
    ['a flag spelled with tag characters', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'],
    ['a flag spelled with regional indicators', '🇫🇷'],
  ])('keeps %s as it is', (_, emoji) => {
    expect(canonicalEmoji(emoji)).toBe(emoji);
  });

  it.each([
    ['a text-style heart with no selector', '\u2764'],
    ['a heart already in emoji style', '\u2764\uFE0F'],
    ['a heart asked for in text style', '\u2764\uFE0E'],
  ])('gives %s the emoji-style selector', (_, emoji) => {
    expect(canonicalEmoji(emoji)).toBe('\u2764\uFE0F');
  });

  it.each([
    ['with no selector', '1\u20E3'],
    ['with its selector', '1\uFE0F\u20E3'],
  ])('spells a keycap %s as fully qualified', (_, emoji) => {
    expect(canonicalEmoji(emoji)).toBe('1\uFE0F\u20E3');
  });

  // A skin tone already asks for emoji style, so no selector precedes it.
  it.each([
    ['without one', '\u261D\u{1F3FD}'],
    ['given one', '\u261D\uFE0F\u{1F3FD}'],
  ])('puts no selector before a skin tone, %s', (_, emoji) => {
    expect(canonicalEmoji(emoji)).toBe('\u261D\u{1F3FD}');
  });

  it.each([
    ['nothing', ''],
    ['a letter', 'a'],
    ['a digit', '1'],
    ['an emoji behind a space', ' 👍'],
    ['two emoji', '👍👍'],
    ['two text-style emoji', '❤️❤️'],
    ['half a flag', '\u{1F1FA}'],
    ['a skin tone on its own', '\u{1F3FD}'],
    ['a hair component on its own', '\u{1F9B0}'],
    ['a very long run of emoji', '👍'.repeat(5_000)],
    // Only the length limit refuses this one: without it, the selectors come off and a heart is left.
    ['one emoji buried in selectors', '\u2764' + '\uFE0F'.repeat(64)],
  ])('refuses %s', (_, input) => {
    expect(canonicalEmoji(input)).toBeNull();
  });
});
