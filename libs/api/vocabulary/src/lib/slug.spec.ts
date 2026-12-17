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

  it('keeps the symbols of a name that has no letter or number', () => {
    expect(toSlug('?!')).toBe('?!');
    expect(toSlug(' ♠ ♣ ')).toBe('♠-♣');
  });

  it('slugs only a blank name to nothing', () => {
    expect(toSlug('   ')).toBe('');
  });
});
