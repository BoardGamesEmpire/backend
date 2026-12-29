import type { List, PrismaClient } from '@bge/database';
import { ListKind, PlatformType, ProductKind, Reach } from '@bge/database';
import { addProductVersion, createProduct } from '@bge/product';
import { randomUUID } from 'node:crypto';

/** What a spec may choose about a list it arranges; the rest takes the schema's defaults. */
export interface ArrangeListOptions {
  readonly description?: string;
  readonly kind?: ListKind;

  /** Defaults to a unique name for a Custom list and to none for a Wishlist, which may go unnamed (#1241). */
  readonly name?: string | null;

  readonly position?: number;
  readonly reach?: Reach;
}

/** The ids a spec needs from an arranged platform game. */
export interface ArrangedPlatformGame {
  readonly gameId: string;
  readonly platformGameId: string;
}

/**
 * Writes a list straight through the database client, so a spec can set up rows no route may create.
 * A registered user already has a wishlist from provisioning, so arranging a `Wishlist` for one is
 * refused; use {@link findWishlist} instead.
 */
export function arrangeList(prisma: PrismaClient, ownerId: string, options: ArrangeListOptions = {}): Promise<List> {
  const kind = options.kind ?? ListKind.Custom;
  const name = options.name !== undefined ? options.name : kind === ListKind.Custom ? uniqueName('e2e list') : null;

  return prisma.list.create({
    data: {
      userId: ownerId,
      kind,
      name,
      ...(options.reach !== undefined && { reach: options.reach }),
      ...(options.description !== undefined && { description: options.description }),
      ...(options.position !== undefined && { position: options.position }),
    },
  });
}

/**
 * The wishlist provisioning gave a registered user (#1241). Every actor made
 * through the normal sign-up path already has one, and a user can hold only one,
 * so a spec that needs a wishlist reads this rather than arranging another.
 * Throws if the user has none.
 */
export function findWishlist(prisma: PrismaClient, ownerId: string): Promise<List> {
  return prisma.list.findFirstOrThrow({ where: { userId: ownerId, kind: ListKind.Wishlist } });
}

/** A game with no platform game. `createdById` is optional on a game. */
export function arrangeGame(
  prisma: PrismaClient,
  options: { createdById?: string; reach?: Reach } = {},
): Promise<{ id: string }> {
  return prisma.game.create({
    data: {
      title: uniqueName('e2e game'),
      reach: options.reach ?? Reach.Public,
      ...(options.createdById !== undefined && { createdById: options.createdById }),
    },
    select: { id: true },
  });
}

/**
 * A game with one platform game on a platform of its own, or a further platform
 * game of `gameId` when one is given.
 */
export async function arrangePlatformGame(
  prisma: PrismaClient,
  options: { gameId?: string } = {},
): Promise<ArrangedPlatformGame> {
  const gameId = options.gameId ?? (await arrangeGame(prisma)).id;
  const token = randomUUID().slice(0, 8);
  const platform = await prisma.platform.create({
    data: { name: `e2e platform ${token}`, slug: `e2e-platform-${token}`, platformType: PlatformType.Other },
    select: { id: true },
  });
  const platformGame = await prisma.platformGame.create({
    data: { gameId, platformId: platform.id },
    select: { id: true },
  });

  return { gameId, platformGameId: platformGame.id };
}

/** A product with one version, both titled so a leak of either is found by its text. */
export interface ArrangedProduct {
  readonly productId: string;
  readonly title: string;
  readonly versionId: string;
  readonly versionTitle: string;
}

/** A product of `createdById`'s with one version, written as `@bge/product` writes them (#1573). */
export function arrangeProduct(prisma: PrismaClient, createdById: string, reach: Reach): Promise<ArrangedProduct> {
  const title = uniqueName('e2e product');
  const versionTitle = uniqueName('e2e version');

  return prisma.$transaction(async (tx) => {
    const { id: productId } = await createProduct(tx, { createdById, kind: ProductKind.Book, reach, title });
    const { id: versionId } = await addProductVersion(tx, productId, {
      format: 'PDF',
      publishYear: 2024,
      title: versionTitle,
    });

    return { productId, title, versionId, versionTitle };
  });
}

/** A further version of `productId`. */
export function arrangeProductVersion(prisma: PrismaClient, productId: string): Promise<{ id: string }> {
  return prisma.$transaction((tx) => addProductVersion(tx, productId, { title: uniqueName('e2e version') }));
}

/** Deletes a product or one version as `DELETE /products/:id` does, by its tombstone, versions included. */
export async function deleteProduct(prisma: PrismaClient, productId: string): Promise<void> {
  await prisma.product.updateMany({
    where: { OR: [{ id: productId }, { parentId: productId }] },
    data: { deletedAt: new Date() },
  });
}

function uniqueName(prefix: string): string {
  return `${prefix} ${randomUUID().slice(0, 8)}`;
}
