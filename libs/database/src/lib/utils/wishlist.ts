import type { Prisma } from '../client';

/**
 * The id of the wishlist `wishlistWhere` finds, or `null` when it finds none
 * (#1241): what {@link readWishlistedPlatformGames} and
 * {@link readWishlistedProducts} read, so a page of both finds it once (#1573).
 *
 * `wishlistWhere` is a list `where` already composed under the list read
 * ceiling. It sits in this read's own top-level `where`, where the CASL
 * extension hoists a deny-all out, so it fails closed. The entry reads then
 * name that wishlist by id, with no list filter inside them. This helper holds
 * no permission logic.
 */
export async function findWishlistId(
  db: Pick<Prisma.TransactionClient, 'list'>,
  wishlistWhere: Prisma.ListWhereInput,
): Promise<string | null> {
  const wishlist = await db.list.findFirst({ where: wishlistWhere, select: { id: true } });

  return wishlist?.id ?? null;
}

/**
 * The platform games of `platformGames` that the wishlist `wishlistId` holds,
 * directly or through their game, or `null` when `wishlistId` is (#1241).
 *
 * - `null`, not an empty set, when the wishlist itself can't be read
 *   ({@link findWishlistId}): an API key whose list grant is pinned to one
 *   custom list, or a user with no wishlist row. "Not on your wishlist" would
 *   claim a wishlist was checked.
 * - A wishlisted game marks every platform game of that game in the input; a
 *   wishlisted platform game marks only itself.
 * - An empty input reads nothing.
 */
export async function readWishlistedPlatformGames(
  db: Pick<Prisma.TransactionClient, 'listEntry'>,
  platformGames: readonly { readonly gameId: string; readonly id: string }[],
  wishlistId: string | null,
): Promise<ReadonlySet<string> | null> {
  if (wishlistId === null) {
    return null;
  }

  if (platformGames.length === 0) {
    return new Set();
  }

  const platformGameIds = platformGames.map(({ id }) => id);
  const gameIds = [...new Set(platformGames.map(({ gameId }) => gameId))];

  const entries = await db.listEntry.findMany({
    where: {
      listId: wishlistId,
      OR: [{ platformGameId: { in: platformGameIds } }, { gameId: { in: gameIds } }],
    },
    select: { platformGameId: true, gameId: true },
  });

  const heldPlatformGameIds = new Set(
    entries.flatMap(({ platformGameId }) => (platformGameId ? [platformGameId] : [])),
  );
  const heldGameIds = new Set(entries.flatMap(({ gameId }) => (gameId ? [gameId] : [])));

  return new Set(
    platformGames
      .filter(({ id, gameId }) => heldPlatformGameIds.has(id) || heldGameIds.has(gameId))
      .map(({ id }) => id),
  );
}

/**
 * The products of `productIds` that the wishlist `wishlistId` holds, or `null`
 * when `wishlistId` is, as {@link readWishlistedPlatformGames} answers (#1573).
 * An entry that names one version of a product still marks the product: it is
 * the product the user wants. An empty input reads nothing.
 */
export async function readWishlistedProducts(
  db: Pick<Prisma.TransactionClient, 'listEntry'>,
  productIds: readonly string[],
  wishlistId: string | null,
): Promise<ReadonlySet<string> | null> {
  if (wishlistId === null) {
    return null;
  }

  if (productIds.length === 0) {
    return new Set();
  }

  const entries = await db.listEntry.findMany({
    where: { listId: wishlistId, productId: { in: [...new Set(productIds)] } },
    select: { productId: true },
  });

  return new Set(entries.flatMap(({ productId }) => (productId ? [productId] : [])));
}
