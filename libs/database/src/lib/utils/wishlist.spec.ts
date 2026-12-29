import type { Prisma } from '../client';
import { findWishlistId, readWishlistedPlatformGames, readWishlistedProducts } from './wishlist';

/** A stand-in for the wishlist where a service composes under the list read ceiling. */
const WISHLIST_WHERE: Prisma.ListWhereInput = { id: 'sentinel-wishlist-where' };

const stubEntries = (rows: unknown[] = []) => {
  const findMany = jest.fn().mockResolvedValue(rows);

  return { db: { listEntry: { findMany } } as never as Parameters<typeof readWishlistedPlatformGames>[0], findMany };
};

describe('findWishlistId', () => {
  const stubLists = (wishlist: { id: string } | null) => {
    const findFirst = jest.fn().mockResolvedValue(wishlist);

    return { db: { list: { findFirst } } as never as Parameters<typeof findWishlistId>[0], findFirst };
  };

  // The ceiling-composed where sits in the read's own top-level where (#1241).
  it('answers the id of the wishlist the given where finds (#1241)', async () => {
    const { db, findFirst } = stubLists({ id: 'wishlist-1' });

    await expect(findWishlistId(db, WISHLIST_WHERE)).resolves.toBe('wishlist-1');
    expect(findFirst.mock.calls).toEqual([[{ where: WISHLIST_WHERE, select: { id: true } }]]);
  });

  it('answers null when the where finds no wishlist (#1241)', async () => {
    const { db } = stubLists(null);

    await expect(findWishlistId(db, WISHLIST_WHERE)).resolves.toBeNull();
  });
});

describe('readWishlistedPlatformGames', () => {
  // A wishlisted game matches every platform game of that game; a wishlisted
  // platform game matches only itself (#1241).
  it('marks a platform game wishlisted directly or through its game, and nothing else (#1241)', async () => {
    const { db, findMany } = stubEntries([
      { platformGameId: 'pg1', gameId: null },
      { platformGameId: null, gameId: 'g2' },
    ]);

    const result = await readWishlistedPlatformGames(
      db,
      [
        { id: 'pg1', gameId: 'g1' },
        { id: 'pg2', gameId: 'g2' },
        { id: 'pg3', gameId: 'g2' },
        { id: 'pg4', gameId: 'g4' },
      ],
      'wishlist-1',
    );

    expect([...(result ?? [])].sort()).toEqual(['pg1', 'pg2', 'pg3']);
    // The entry read names the wishlist by id, with no list filter (#1241).
    expect(findMany.mock.calls).toEqual([
      [
        {
          where: {
            listId: 'wishlist-1',
            OR: [{ platformGameId: { in: ['pg1', 'pg2', 'pg3', 'pg4'] } }, { gameId: { in: ['g1', 'g2', 'g4'] } }],
          },
          select: { platformGameId: true, gameId: true },
        },
      ],
    ]);
  });

  // An API key whose list grant is pinned to one custom list, or a user with
  // no wishlist row, reads no wishlist. Every row then says "not yours to
  // know", not "not on your wishlist" (#1241).
  it('answers null, not an empty set, when no wishlist is readable, and reads no entries (#1241)', async () => {
    const { db, findMany } = stubEntries();

    await expect(readWishlistedPlatformGames(db, [{ id: 'pg1', gameId: 'g1' }], null)).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  // `in: []` would still cost a round trip (#1241).
  it('reads nothing for an empty input (#1241)', async () => {
    const { db, findMany } = stubEntries();

    const result = await readWishlistedPlatformGames(db, [], 'wishlist-1');

    expect(result?.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('readWishlistedProducts (#1573)', () => {
  it('marks the products the wishlist holds, and nothing else', async () => {
    const { db, findMany } = stubEntries([{ productId: 'p2' }]);

    const result = await readWishlistedProducts(db, ['p1', 'p2', 'p2'], 'wishlist-1');

    expect([...(result ?? [])]).toEqual(['p2']);
    expect(findMany.mock.calls).toEqual([
      [{ where: { listId: 'wishlist-1', productId: { in: ['p1', 'p2'] } }, select: { productId: true } }],
    ]);
  });

  it('answers null, not an empty set, when no wishlist is readable, and reads no entries', async () => {
    const { db, findMany } = stubEntries();

    await expect(readWishlistedProducts(db, ['p1'], null)).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('reads nothing for an empty input', async () => {
    const { db, findMany } = stubEntries();

    const result = await readWishlistedProducts(db, [], 'wishlist-1');

    expect(result?.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});
