import { ContentType } from '@bge/database';
import type { ScalarInput, StoredScalars } from './fill-empty';
import { emptyScalarsOnly } from './fill-empty';

describe('emptyScalarsOnly (#927)', () => {
  const EMPTY: StoredScalars = {
    averageRating: null,
    bayesRating: null,
    complexity: null,
    description: null,
    image: null,
    maxPlayers: null,
    maxPlayTime: null,
    minAge: null,
    minPlayers: null,
    minPlayTime: null,
    publishYear: null,
    ratingsCount: null,
    thumbnail: null,
  };

  const VALUES = {
    averageRating: 8.9,
    bayesRating: 8.4,
    complexity: 2.5,
    description: 'Think with portals',
    image: 'https://example.com/image.png',
    maxPlayers: 2,
    maxPlayTime: 120,
    minAge: 10,
    minPlayers: 1,
    minPlayTime: 60,
    publishYear: 2011,
    ratingsCount: 1200,
    thumbnail: 'https://example.com/thumbnail.png',
  };

  const sent = (overrides: Partial<ScalarInput> = {}): ScalarInput => ({
    contentType: ContentType.BaseGame,
    title: 'Portal 2',
    ...overrides,
  });

  it('fills every field a game lacks, and never answers its title or content type', () => {
    expect(emptyScalarsOnly(EMPTY, sent(VALUES))).toEqual(VALUES);
  });

  it('writes nothing over a field that holds a value', () => {
    const stored = { ...VALUES, averageRating: 1, description: 'Stored', maxPlayers: 9, minPlayTime: 5 };

    expect(emptyScalarsOnly(stored, sent(VALUES))).toEqual({});
  });

  it('counts a stored 0 as a value, and sends one', () => {
    expect(emptyScalarsOnly({ ...EMPTY, minAge: 0 }, sent({ minAge: 10, ratingsCount: 0 }))).toEqual({
      ratingsCount: 0,
    });
  });

  it('fills a description stored as an empty string', () => {
    expect(emptyScalarsOnly({ ...EMPTY, description: '' }, sent({ description: 'Stored now' }))).toEqual({
      description: 'Stored now',
    });
  });

  // The caller writes nothing when there is nothing here, so a key with no
  // value would cost a write on every import.
  it.each([
    ['leaves the fields out', {}],
    ['sends undefined', { description: undefined, minPlayers: undefined }],
    ['sends null', { description: null, minPlayers: null }],
    ['sends an empty string', { description: '', image: '' }],
  ])('answers no key at all for an import that %s', (_label, overrides) => {
    expect(Object.keys(emptyScalarsOnly(EMPTY, sent(overrides)))).toEqual([]);
  });

  // A game with a minimum of 4 filled with a maximum of 2 would hold a range
  // no number of players fits.
  it.each([
    ['player counts', { minPlayers: 4 }, { maxPlayers: 2, minPlayers: 2 }],
    ['player counts', { maxPlayers: 4 }, { maxPlayers: 6, minPlayers: 6 }],
    ['play times', { minPlayTime: 90 }, { maxPlayTime: 60, minPlayTime: 60 }],
    ['play times', { maxPlayTime: 90 }, { maxPlayTime: 120, minPlayTime: 120 }],
    ['ratings', { ratingsCount: 3 }, { averageRating: 9, bayesRating: 8, ratingsCount: 5000 }],
    ['ratings', { averageRating: 7 }, { averageRating: 9, bayesRating: 8, ratingsCount: 5000 }],
  ])('fills none of the %s of a game that holds one of them', (_label, stored, incoming) => {
    expect(emptyScalarsOnly({ ...EMPTY, ...stored }, sent(incoming))).toEqual({});
  });

  it('fills the one player count sent, when the game has neither', () => {
    expect(emptyScalarsOnly(EMPTY, sent({ minPlayers: 2 }))).toEqual({ minPlayers: 2 });
  });
});
