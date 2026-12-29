import { ContentType } from '@bge/database';
import type { CountedEntry } from './collection-stats';
import { countCollection } from './collection-stats';

/** An entry of game `gameId`, whose platform game says `platformType`, or nothing. */
const entry = (gameId: string, gameType: ContentType, platformType: ContentType | null = null): CountedEntry => ({
  platformGame: { contentType: platformType, game: { contentType: gameType }, gameId },
});

const { Accessory, BaseGame, DLC, Expansion, Mod, StandaloneExpansion } = ContentType;

describe('countCollection (#1910)', () => {
  it.each<[string, CountedEntry[], { expansions: number; games: number }]>([
    ['nothing', [], { games: 0, expansions: 0 }],
    ['one game on two platforms', [entry('a', BaseGame), entry('a', BaseGame)], { games: 1, expansions: 0 }],
    ['an expansion and a DLC', [entry('a', Expansion), entry('b', DLC)], { games: 0, expansions: 2 }],
    [
      'one expansion on two platforms, and twice on one of them',
      [entry('a', Expansion), entry('a', Expansion), entry('a', Expansion)],
      { games: 0, expansions: 1 },
    ],
    [
      'a standalone expansion, a mod and an accessory',
      [entry('a', StandaloneExpansion), entry('b', Mod), entry('c', Accessory)],
      { games: 3, expansions: 0 },
    ],
    // One platform sells it as a game in its own right, so the owner has a game.
    [
      'an expansion one of whose platforms has it as a base game',
      [entry('a', Expansion), entry('a', Expansion, BaseGame)],
      { games: 1, expansions: 0 },
    ],
    [
      'the same, in the other order',
      [entry('a', Expansion, BaseGame), entry('a', Expansion)],
      { games: 1, expansions: 0 },
    ],
    [
      'a product, which is no game (#1573)',
      [{ platformGame: null }, entry('a', BaseGame)],
      { games: 1, expansions: 0 },
    ],
    ['a base game whose only platform has it as a DLC', [entry('a', BaseGame, DLC)], { games: 0, expansions: 1 }],
  ])('counts %s', (_what, entries, expected) => {
    expect(countCollection(entries)).toStrictEqual(expected);
  });
});
