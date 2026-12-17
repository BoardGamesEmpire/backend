import { toSlug } from './slug';

describe('toSlug', () => {
  it.each([
    ['Worker Placement', 'worker-placement'],
    ['Deck, Bag, and Pool Building', 'deck-bag-and-pool-building'],
    ['Café', 'cafe'],
    ['Warhammer 40.000', 'warhammer-40000'],
  ])('slugs %j to %j', (name, slug) => {
    expect(toSlug(name)).toBe(slug);
  });

  // A name in another script once slugged to '', and every such name shared
  // one record per vocabulary (#1395).
  it.each([
    ['真・女神転生', '真女神転生'],
    ['ペルソナ', 'ペルソナ'],
    ['Ведьмак 3', 'ведьмак-3'],
    ['हिन्दी', 'हिन्दी'],
  ])('keeps the letters of %j', (name, slug) => {
    expect(toSlug(name)).toBe(slug);
  });

  it('gives two names in another script two slugs', () => {
    expect(toSlug('真・女神転生')).not.toBe(toSlug('ペルソナ'));
  });

  // Only a Latin letter loses its accents. In another script the mark can make
  // the letter: Cyrillic й is и plus a breve, and Май is not Маи (#1395).
  it('keeps the marks that make a letter in another script', () => {
    expect(toSlug('Май')).toBe('май');
    expect(toSlug('Май')).not.toBe(toSlug('Маи'));
  });

  it('strips the accents of every Latin letter of a name', () => {
    expect(toSlug('Pokémon Ça Ira')).toBe('pokemon-ca-ira');
  });

  it('keeps the symbols of a name that has no letter or number', () => {
    expect(toSlug('?!')).toBe('?!');
    expect(toSlug(' ♠ ♣ ')).toBe('♠-♣');
  });

  // A hyphen survived the strip, so two such names once both slugged to '-'
  // and shared one record (#1395).
  it('keeps the symbols of such a name around a hyphen', () => {
    expect(toSlug('♠-♣')).toBe('♠-♣');
    expect(toSlug('♠-♣')).not.toBe(toSlug('♥-♦'));
  });

  // An emoji's variation selector is a mark: it once counted as a letter, so
  // ♠️ and ♥️ both slugged to the selector alone and shared a record (#1395).
  it('keeps a symbol that carries a variation selector', () => {
    expect(toSlug('♠\uFE0F')).toBe('♠\uFE0F');
    expect(toSlug('♠\uFE0F')).not.toBe(toSlug('♥\uFE0F'));
  });

  it('strips a symbol of a worded name together with its marks', () => {
    expect(toSlug('♠\uFE0F Cards ♥\uFE0F')).toBe('cards');
  });

  // Only a Latin letter's accents are stripped, so marks with no letter
  // under them stay, and such a name keeps its own slug (#1395).
  it('keeps a name of combining marks alone', () => {
    expect(toSlug('\u0301')).toBe('\u0301');
    expect(toSlug('\u0301')).not.toBe(toSlug('\u0300\u0300'));
  });

  it('slugs only a blank name to nothing', () => {
    expect(toSlug('   ')).toBe('');
  });
});
