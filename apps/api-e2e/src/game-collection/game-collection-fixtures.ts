import type { PrismaClient, Reach } from '@bge/database';
import { GameMedium } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { tabletopPlatform } from '../support/seeded-platforms';

/**
 * One collection entry for `ownerId`, arranged directly in the database, on a
 * game of its own so the user × platform game × medium key never collides.
 * The platform is seeded reference data and survives the sweep; the game is
 * created per call.
 *
 * Extracted when a second suite needed it (#514), on the concrete-first rule
 * `../support/wire.ts` describes. The entry owns one copy, as one the api
 * adds would (#1231).
 */
export async function arrangeCollectionEntry(prisma: PrismaClient, ownerId: string, reach: Reach): Promise<string> {
  const platform = await tabletopPlatform(prisma);
  const game = await prisma.game.create({
    data: { title: `e2e game ${randomUUID().slice(0, 8)}` },
    select: { id: true },
  });
  const platformGame = await prisma.platformGame.create({
    data: { gameId: game.id, platformId: platform.id },
    select: { id: true },
  });

  const entry = await prisma.gameCollection.create({
    data: {
      userId: ownerId,
      platformGameId: platformGame.id,
      medium: GameMedium.Physical,
      reach,
      copies: { create: {} },
    },
    select: { id: true },
  });

  return entry.id;
}

/** What a spec chooses about an entry of a product: who can read it, and which version its copy is. */
export interface ArrangeProductEntryOptions {
  readonly productId: string;
  readonly reach: Reach;
  readonly versionId?: string;
}

/**
 * One physical collection entry of `ownerId`'s for a product (#1573), arranged
 * directly in the database, owning one copy, of `versionId` when one is given.
 */
export async function arrangeProductEntry(
  prisma: PrismaClient,
  ownerId: string,
  { productId, reach, versionId }: ArrangeProductEntryOptions,
): Promise<string> {
  const entry = await prisma.gameCollection.create({
    data: {
      userId: ownerId,
      productId,
      medium: GameMedium.Physical,
      reach,
      copies: { create: { productVersionId: versionId } },
    },
    select: { id: true },
  });

  return entry.id;
}

/**
 * The platform game a collection entry holds, and its game. Throws for an entry
 * of a product, which holds neither (#1573).
 */
export async function platformGameOf(
  prisma: PrismaClient,
  entryId: string,
): Promise<{ gameId: string; platformGameId: string }> {
  const { gameId, id } = await prisma.platformGame.findFirstOrThrow({
    where: { collections: { some: { id: entryId } } },
    select: { gameId: true, id: true },
  });

  return { gameId, platformGameId: id };
}
