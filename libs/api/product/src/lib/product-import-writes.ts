/**
 * What a product import writes (#1576): the product a DataGateway link names,
 * new, updated or brought back, with its credits and versions, and then its
 * links to the games the game catalog holds.
 *
 * The functions resolve nothing: every id they are given is already the
 * server's. They run in the caller's open transaction, under the default READ
 * COMMITTED isolation, check no permission and keep to the lock order
 * `product-writes` describes.
 */
import type { GameType, Prisma, ProductKind } from '@bge/database';
import { lockUserKeyShare, ProductGameRole, Reach } from '@bge/database';
import type { CreateProductVersionInput, LockedProduct, ProductLinkInput } from './product-writes';
import { addProductVersion, createProduct, lockLiveGames, lockProduct } from './product-writes';
import { productNotFound, productVersionHasNoLinks, productVersionNotNestable } from './product.errors';

/** A game a DataGateway links a product to, by its external id there (#1576). */
export interface ImportedGameLink {
  externalId: string;
  role: ProductGameRole;
}

/** A version of an imported product (#1576). */
export interface ImportedProductVersion extends Omit<CreateProductVersionInput, 'languageTagIds'> {
  externalId: string;
  languageTagIds: readonly string[];
  publisherIds: readonly string[];
  sourceUrl?: string | null;
}

/**
 * A product as an import stores it (#1576). A field left out is left as it is
 * on a re-import, and a null one is cleared, as for a game.
 */
export interface ImportedProduct {
  artistIds: readonly string[];
  averageRating?: number | null;
  bayesRating?: number | null;

  /** Markdown, already sanitized: it is stored as given. */
  description?: string | null;

  designerIds: readonly string[];
  externalId: string;
  gameLinks: readonly ImportedGameLink[];
  gameType: GameType | null;
  gatewayId: string;
  image?: string | null;
  kind: ProductKind;

  /** The service account. */
  ownerId: string;

  /** Null when the platform is unset, or its vocabulary link isn't resolved. */
  platformId: string | null;

  publisherIds: readonly string[];
  publishYear?: number | null;
  ratingsCount?: number | null;
  sourceUrl?: string | null;
  subtitle?: string | null;
  thumbnail?: string | null;
  title: string;
  versions: readonly ImportedProductVersion[];
}

export interface ImportedProductResult {
  created: boolean;
  productId: string;
  restored: boolean;

  /** Versions whose external id already names another product, for the caller to log. */
  skippedVersionIds: string[];
}

/** The list of a product's DataGateway link that holds the games of each role (#1576). */
const LINK_ID_KEY = {
  [ProductGameRole.Plays]: 'playsExternalIds',
  [ProductGameRole.Adds]: 'addsExternalIds',
  [ProductGameRole.Supports]: 'supportsExternalIds',
  [ProductGameRole.Component]: 'componentExternalIds',
} as const satisfies Record<ProductGameRole, keyof Prisma.ProductSourceUncheckedCreateInput>;

type LinkIds = Record<(typeof LINK_ID_KEY)[ProductGameRole], string[]>;

/**
 * Stores the product the DataGateway link `(gatewayId, externalId)` names
 * (#1576). A new one is Public and the service account's. One that exists is
 * updated, and restored with the versions deleted with it when it was deleted.
 * No link to a game is made: {@link addMissingProductGameLinks} does that once
 * the games are known.
 *
 * The caller runs the whole transaction again when it fails with a unique
 * violation or a deadlock, either of which aborts it in Postgres. Two imports
 * of one new product can both find no link, and the loser's insert of it is
 * refused. A link that names a version is `PRODUCT_VERSION_NOT_NESTABLE`.
 */
export async function importProduct(
  tx: Prisma.TransactionClient,
  input: ImportedProduct,
): Promise<ImportedProductResult> {
  await lockUserKeyShare(tx, input.ownerId);
  const source = await tx.productSource.findUnique({
    where: { gatewayId_externalId: { gatewayId: input.gatewayId, externalId: input.externalId } },
    select: { productId: true },
  });

  const { productId, restored } =
    source === null
      ? { productId: await createImported(tx, input), restored: false }
      : await updateImported(tx, source.productId, input);

  await addCredits(tx, productId, input);
  const skippedVersionIds = await importVersions(tx, productId, input);

  return { productId, created: source === null, restored, skippedVersionIds };
}

/**
 * Adds the links a product doesn't have yet, and returns the games newly linked
 * (#1576). A role that stands is kept, and no link is removed. One removed by
 * hand is missing like any other, so it is added again. When two of
 * `links` name one game, the first one's role is stored. A game that is missing
 * or deleted is left out, and so is a Plays link when the product has no
 * platform.
 *
 * A product that is gone or deleted takes no link and is not refused: a delete
 * that lands between a caller's read and this lock never fails the import that
 * called it. A version has no links of its own
 * (`PRODUCT_VERSION_HAS_NO_LINKS`).
 */
export async function addMissingProductGameLinks(
  tx: Prisma.TransactionClient,
  productId: string,
  links: readonly ProductLinkInput[],
): Promise<string[]> {
  const product = await lockProduct(tx, productId);
  if (product === null || product.deletedAt !== null) {
    return [];
  }

  if (product.parentId !== null) {
    throw productVersionHasNoLinks();
  }

  const games = await lockLiveGames(
    tx,
    links.map(({ gameId }) => gameId),
  );
  const added = await tx.productGame.createManyAndReturn({
    data: links
      .filter(
        ({ gameId, role }) => games.has(gameId) && (role !== ProductGameRole.Plays || product.platformId !== null),
      )
      .map(({ gameId, role }) => ({ productId, gameId, role })),
    skipDuplicates: true,
    select: { gameId: true },
  });

  return added.map(({ gameId }) => gameId);
}

async function createImported(tx: Prisma.TransactionClient, input: ImportedProduct): Promise<string> {
  const { id } = await createProduct(tx, {
    createdById: input.ownerId,
    description: input.description,
    gameType: input.gameType,
    image: input.image,
    kind: input.kind,
    platformId: input.platformId,
    publishYear: input.publishYear,
    reach: Reach.Public,
    subtitle: input.subtitle,
    thumbnail: input.thumbnail,
    title: input.title,
  });

  await tx.product.update({
    where: { id },
    data: {
      averageRating: input.averageRating,
      bayesRating: input.bayesRating,
      ratingsCount: input.ratingsCount,
      sources: {
        create: {
          gatewayId: input.gatewayId,
          externalId: input.externalId,
          sourceUrl: input.sourceUrl,
          ...linkIds(input.gameLinks),
        },
      },
    },
  });

  return id;
}

/**
 * Locks the product a DataGateway link names, brings it back if it was deleted,
 * and overwrites what the DataGateway sends.
 */
async function updateImported(
  tx: Prisma.TransactionClient,
  productId: string,
  input: ImportedProduct,
): Promise<{ productId: string; restored: boolean }> {
  await lockVersionUpdaters(tx, productId);
  const product = await lockProduct(tx, productId);
  if (product === null) {
    throw productNotFound(productId);
  }

  if (product.parentId !== null) {
    throw productVersionNotNestable();
  }

  if (product.deletedAt !== null) {
    await restore(tx, product.id, product.deletedAt);
  }

  await overwrite(tx, product, input);

  return { productId, restored: product.deletedAt !== null };
}

/**
 * Locks the users the versions of a product name as their last updater, before
 * the product (#1576). A re-import can write a version's row twice, and the
 * second write makes Postgres check that user again, which would wait on their
 * account's deletion while the deletion waits on the version. A user who
 * becomes a version's updater after this unlocked read isn't locked, and the
 * deadlock their deletion can then cause is covered by the caller running the
 * import again.
 */
async function lockVersionUpdaters(tx: Prisma.TransactionClient, productId: string): Promise<void> {
  const versions = await tx.product.findMany({
    where: { parentId: productId, updatedById: { not: null } },
    select: { updatedById: true },
  });
  const userIds = new Set(versions.map(({ updatedById }) => updatedById).filter((userId) => userId !== null));

  for (const userId of [...userIds].sort()) {
    await lockUserKeyShare(tx, userId);
  }
}

/**
 * Brings a deleted product back with the versions deleted with it, which
 * `softDeleteProduct` stamped with its time. A version deleted on its own has
 * another, and stays deleted. The product is then not announced yet, as a new
 * one isn't.
 */
async function restore(tx: Prisma.TransactionClient, productId: string, deletedAt: Date): Promise<void> {
  await tx.product.updateMany({
    where: { OR: [{ id: productId }, { parentId: productId }], deletedAt },
    data: { deletedAt: null },
  });
  await tx.productSource.updateMany({ where: { productId }, data: { announcedAt: null } });
}

/**
 * Writes what the DataGateway sends over the product. A game type only fills a
 * missing one, and a platform is never cleared, since the server may not know
 * what the DataGateway named.
 */
async function overwrite(tx: Prisma.TransactionClient, product: LockedProduct, input: ImportedProduct): Promise<void> {
  await tx.product.update({
    where: { id: product.id },
    data: {
      averageRating: input.averageRating,
      bayesRating: input.bayesRating,
      description: input.description,
      image: input.image,
      kind: input.kind,
      publishYear: input.publishYear,
      ratingsCount: input.ratingsCount,
      subtitle: input.subtitle,
      thumbnail: input.thumbnail,
      title: input.title,
      ...(product.gameType === null && { gameType: input.gameType }),
      ...(input.platformId !== null && { platformId: input.platformId }),
    },
  });

  // A version's kind is its product's (#1571).
  if (input.kind !== product.kind) {
    await tx.product.updateMany({ where: { parentId: product.id }, data: { kind: input.kind } });
  }

  await tx.productSource.update({
    where: { gatewayId_externalId: { gatewayId: input.gatewayId, externalId: input.externalId } },
    data: { sourceUrl: input.sourceUrl, ...linkIds(input.gameLinks) },
  });
}

function linkIds(links: readonly ImportedGameLink[]): LinkIds {
  const ids: LinkIds = {
    playsExternalIds: [],
    addsExternalIds: [],
    supportsExternalIds: [],
    componentExternalIds: [],
  };
  for (const { externalId, role } of links) {
    ids[LINK_ID_KEY[role]].push(externalId);
  }

  return ids;
}

/** Credits are added and never removed, so one added by hand stays. */
async function addCredits(tx: Prisma.TransactionClient, productId: string, input: ImportedProduct): Promise<void> {
  await addPublishers(tx, productId, input.publisherIds);
  await tx.productDesigner.createMany({
    data: input.designerIds.map((designerId) => ({ productId, designerId })),
    skipDuplicates: true,
  });
  await tx.productArtist.createMany({
    data: input.artistIds.map((artistId) => ({ productId, artistId })),
    skipDuplicates: true,
  });
}

async function addPublishers(
  tx: Prisma.TransactionClient,
  productId: string,
  publisherIds: readonly string[],
): Promise<void> {
  await tx.productPublisher.createMany({
    data: publisherIds.map((publisherId) => ({ productId, publisherId })),
    skipDuplicates: true,
  });
}

/**
 * Adds or updates each version sent, and returns the external ids of those
 * skipped because they name another product. A version moves to no other
 * product, one deleted stays deleted, and one no longer sent is kept.
 *
 * In the order of their external ids, whatever order they came in: two imports
 * that add the same new versions then meet at the first one, rather than each
 * holding a DataGateway link the other is about to insert.
 */
async function importVersions(
  tx: Prisma.TransactionClient,
  productId: string,
  { gatewayId, versions }: ImportedProduct,
): Promise<string[]> {
  const skipped: string[] = [];

  const ordered = [...versions].sort((a, b) =>
    a.externalId < b.externalId ? -1 : Number(a.externalId > b.externalId),
  );
  for (const version of ordered) {
    const { externalId, publisherIds, sourceUrl } = version;
    const source = await tx.productSource.findUnique({
      where: { gatewayId_externalId: { gatewayId, externalId } },
      select: { product: { select: { id: true, parentId: true } } },
    });

    if (source === null) {
      const { id } = await addProductVersion(tx, productId, version);
      await tx.productSource.create({ data: { productId: id, gatewayId, externalId, sourceUrl } });
      await addPublishers(tx, id, publisherIds);
    } else if (source.product.parentId !== productId) {
      skipped.push(externalId);
    } else if (await overwriteVersion(tx, source.product.id, version)) {
      await addPublishers(tx, source.product.id, publisherIds);
      await tx.productSource.update({
        where: { gatewayId_externalId: { gatewayId, externalId } },
        data: { sourceUrl },
      });
    }
  }

  return skipped;
}

/**
 * Writes a version's facts and adds the languages it lacks. Answers false, with
 * nothing written, for a deleted one: the `where` is rechecked under the row's
 * lock, so a delete that lands first is not written over.
 */
async function overwriteVersion(
  tx: Prisma.TransactionClient,
  id: string,
  version: ImportedProductVersion,
): Promise<boolean> {
  const { count } = await tx.product.updateMany({
    where: { id, deletedAt: null },
    data: {
      description: version.description,
      format: version.format,
      image: version.image,
      isbn10: version.isbn10,
      isbn13: version.isbn13,
      pageCount: version.pageCount,
      productCode: version.productCode,
      publishYear: version.publishYear,
      subtitle: version.subtitle,
      thumbnail: version.thumbnail,
      title: version.title,
    },
  });
  if (count === 0) {
    return false;
  }

  await tx.productLanguage.createMany({
    data: version.languageTagIds.map((languageTagId) => ({ productId: id, languageTagId })),
    skipDuplicates: true,
  });

  return true;
}
