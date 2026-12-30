/**
 * The product writes (#1571), and the rules a database row can't prove on its
 * own: which platform a product is on, its links to games, the one level of
 * versions, and what a version copies from its parent.
 *
 * The product routes (#1577) call these, and the import (#1576) does, through
 * `product-import-writes`, so the two can't disagree. Every function runs in
 * the caller's open transaction, under the default READ COMMITTED isolation,
 * and checks no permission: whoever calls one has already decided the actor
 * may.
 *
 * Rows are locked in one order, which any other write to a product follows
 * too: the users the write refers to (`FOR KEY SHARE`), then the product (`FOR
 * UPDATE`), then the games it links (`FOR KEY SHARE`), then its links or
 * versions. Users come first because deleting an account
 * locks the user and only then sets the products naming them to null (#228): a
 * write that held a product and then referred to the user would leave each
 * waiting on the other. A caller that makes several writes in one transaction
 * takes {@link lockUserKeyShare} on the users it stamps before the first,
 * since a later write's user locks would come after an earlier one's product.
 */
import type { GameType, Product, ProductGame, ProductGameRole, ProductKind } from '@bge/database';
import { lockUserKeyShare, Prisma, Reach, TABLETOP_PLATFORM_SLUG } from '@bge/database';
import {
  productGameLinkedTwice,
  productGameNotFound,
  productLanguageNotFound,
  productNotFound,
  productPlatformNotFound,
  productPlatformRequired,
  productServerOwnedStaysPublic,
  productVersionFollowsParent,
  productVersionHasNoLinks,
  productVersionNotNestable,
} from './product.errors';

/** A product's link to a game, and what owning the product does there (#1571). */
export interface ProductLinkInput {
  gameId: string;
  role: ProductGameRole;
}

/** A product to make (#1571). */
export interface CreateProductInput {
  /** The key a retry of this create carries, unique per creator (#1577). */
  clientRequestId?: string | null;

  createdById: string;
  description?: string | null;
  gameType?: GameType | null;
  image?: string | null;
  kind: ProductKind;
  links?: readonly ProductLinkInput[];

  /** Left out means Tabletop; null means none (#1571). */
  platformId?: string | null;

  publishYear?: number | null;
  reach: Reach;
  subtitle?: string | null;
  thumbnail?: string | null;
  title: string;
}

/** A version of a product to make: one printing or format of it (#1571). */
export interface CreateProductVersionInput {
  description?: string | null;
  format?: string | null;
  image?: string | null;
  isbn10?: string | null;
  isbn13?: string | null;

  /** A repeated language tag is stored once. */
  languageTagIds?: readonly string[];

  pageCount?: number | null;
  productCode?: string | null;
  publishYear?: number | null;
  subtitle?: string | null;
  thumbnail?: string | null;
  title: string;
}

/**
 * Changes to a product (#1571). A field left out is left alone, and unlike on
 * create, leaving `platformId` out does not mean Tabletop. `parentId` and the
 * version facts are not among them: a version is never moved, and only a
 * re-import changes its facts (#1576).
 */
export interface UpdateProductInput extends Partial<
  Omit<CreateProductInput, 'clientRequestId' | 'createdById' | 'links'>
> {
  updatedById: string;
}

/** What a write reads of a product once it holds the row (#1571). */
export interface LockedProduct {
  createdById: string | null;
  gameType: GameType | null;
  id: string;

  /** Its creator is a service account, as an imported product's is (#1576). */
  isServerOwned: boolean;

  kind: ProductKind;
  parentId: string | null;
  platformId: string | null;
  reach: Reach;
}

/**
 * The product `id`, deleted or not, with its row locked until the transaction
 * ends, or null when no product has the id (#1571). Every write to a product,
 * its delete included, takes this lock before it writes, so two writes take
 * turns: a link added while a platform is cleared, or a version added while the
 * reach changes, is judged against what the other write left.
 *
 * The product's creator and last updater are locked first (see the order
 * above), a deleted product's too, since a re-import restores it (#1576). Both
 * are read without a lock, so one window is left: another write can commit a
 * new updater between that read and the product lock. That user is not locked,
 * and locking them now would be the reverse order. Should they delete their
 * account while this transaction runs, and this write then needs a version
 * their deletion holds, Postgres aborts one of the two (40P01), and nothing of
 * the aborted one is written. A creator only ever changes to null, by that
 * deletion, so there is no such window for them.
 *
 * The row is read after the lock, not with it: under READ COMMITTED a second
 * statement sees what a transaction that held the lock before us committed.
 * Raw SQL because Prisma has no row-locking clause.
 */
export async function lockProduct(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<(LockedProduct & { deletedAt: Date | null }) | null> {
  await lockStampedUsers(tx, id);
  await tx.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${id} FOR UPDATE`;

  const product = await tx.product.findUnique({
    where: { id },
    select: {
      createdBy: { select: { isServiceAccount: true } },
      createdById: true,
      deletedAt: true,
      gameType: true,
      id: true,
      kind: true,
      parentId: true,
      platformId: true,
      reach: true,
    },
  });

  if (product === null) {
    return null;
  }

  const { createdBy, ...locked } = product;

  return { ...locked, isServerOwned: createdBy?.isServiceAccount === true };
}

/** {@link lockProduct} for a product that has to be live: `PRODUCT_NOT_FOUND` when it is deleted or missing (#1571). */
export async function lockLiveProduct(tx: Prisma.TransactionClient, id: string): Promise<LockedProduct> {
  const product = await lockProduct(tx, id);
  if (product === null || product.deletedAt !== null) {
    throw productNotFound(id);
  }

  return product;
}

/**
 * A product and its links to games (#1571). The platform is Tabletop when
 * `platformId` is left out, and none when it is null, which a Plays link
 * doesn't allow. Every rule is checked before the first insert. A link to a
 * missing or deleted game is `PRODUCT_GAME_NOT_FOUND`, a platform that
 * doesn't exist `PRODUCT_PLATFORM_NOT_FOUND`, and two links to one game
 * `PRODUCT_GAME_LINKED_TWICE`, whatever their roles.
 *
 * `description` is stored as given: a caller that takes it from a user or a
 * DataGateway sanitizes it first.
 */
export async function createProduct(tx: Prisma.TransactionClient, input: CreateProductInput): Promise<Product> {
  const links = input.links ?? [];
  assertOneLinkPerGame(links);
  await lockUserKeyShare(tx, input.createdById);

  const platformId = await platformFor(tx, input.platformId);
  if (platformId === null && links.some(({ role }) => role === 'Plays')) {
    throw productPlatformRequired();
  }

  await assertLiveGames(
    tx,
    links.map(({ gameId }) => gameId),
  );

  return tx.product.create({
    data: {
      clientRequestId: input.clientRequestId,
      createdById: input.createdById,
      description: input.description,
      gameType: input.gameType,
      image: input.image,
      kind: input.kind,
      platformId,
      publishYear: input.publishYear,
      reach: input.reach,
      subtitle: input.subtitle,
      thumbnail: input.thumbnail,
      title: input.title,
      gameLinks: { createMany: { data: links.map(({ gameId, role }) => ({ gameId, role })) } },
    },
  });
}

/**
 * A version of the product `parentId` (#1571). Its reach, creator and kind are
 * the parent's, and its platform and game type stay null, read from the
 * parent. Versions are one deep, so a version of a version is
 * `PRODUCT_VERSION_NOT_NESTABLE`. A deleted or missing parent is
 * `PRODUCT_NOT_FOUND`, and a language tag that doesn't exist
 * `PRODUCT_LANGUAGE_NOT_FOUND`.
 */
export async function addProductVersion(
  tx: Prisma.TransactionClient,
  parentId: string,
  input: CreateProductVersionInput,
): Promise<Product> {
  const parent = await lockLiveProduct(tx, parentId);
  if (parent.parentId !== null) {
    throw productVersionNotNestable();
  }

  const languageTagIds = [...new Set(input.languageTagIds)];
  await assertLanguageTags(tx, languageTagIds);

  return tx.product.create({
    data: {
      createdById: parent.createdById,
      description: input.description,
      format: input.format,
      image: input.image,
      isbn10: input.isbn10,
      isbn13: input.isbn13,
      kind: parent.kind,
      pageCount: input.pageCount,
      parentId,
      productCode: input.productCode,
      publishYear: input.publishYear,
      reach: parent.reach,
      subtitle: input.subtitle,
      thumbnail: input.thumbnail,
      title: input.title,
      languages: { createMany: { data: languageTagIds.map((languageTagId) => ({ languageTagId })) } },
    },
  });
}

/**
 * Links a product to a game, or changes the role of the link it has (#1571).
 * A version has no links of its own, and a Plays link needs a platform.
 *
 * `checkNewLink` is a caller's own check, such as whether the actor may read
 * the game, and throws to refuse (#1577). It runs only when the product has no
 * link to the game yet, and under the product's lock: looked up before the
 * lock, a link could be removed and then made anew without the check.
 */
export async function setProductGameLink(
  tx: Prisma.TransactionClient,
  productId: string,
  { gameId, role }: ProductLinkInput,
  checkNewLink?: () => Promise<void>,
): Promise<ProductGame> {
  const product = await lockLinkableProduct(tx, productId);
  if (checkNewLink !== undefined) {
    const linked = await tx.productGame.findUnique({
      where: { productId_gameId: { productId, gameId } },
      select: { gameId: true },
    });
    if (linked === null) {
      await checkNewLink();
    }
  }

  await assertLiveGames(tx, [gameId]);
  if (role === 'Plays' && product.platformId === null) {
    throw productPlatformRequired();
  }

  return tx.productGame.upsert({
    where: { productId_gameId: { productId, gameId } },
    create: { productId, gameId, role },
    update: { role },
  });
}

/** Whether there was a link to remove. Refuses a version, as {@link setProductGameLink} does (#1571). */
export async function removeProductGameLink(
  tx: Prisma.TransactionClient,
  productId: string,
  gameId: string,
): Promise<boolean> {
  await lockLinkableProduct(tx, productId);
  const { count } = await tx.productGame.deleteMany({ where: { productId, gameId } });

  return count > 0;
}

/**
 * Changes a product (#1571). A new reach or kind is written to its versions in
 * the same transaction, since a version's are its parent's. A version takes no
 * new kind, platform, game type or reach (`PRODUCT_VERSION_FOLLOWS_PARENT`).
 * Clearing the platform while a Plays link stands is
 * `PRODUCT_PLATFORM_REQUIRED`. A product the server owns stays Public
 * (`PRODUCT_SERVER_OWNED_STAYS_PUBLIC`, #1576).
 */
export async function updateProduct(
  tx: Prisma.TransactionClient,
  id: string,
  changes: UpdateProductInput,
): Promise<Product> {
  // Before the product, which may not name this user yet.
  await lockUserKeyShare(tx, changes.updatedById);
  const product = await lockLiveProduct(tx, id);
  // Named one by one, so a property the type doesn't list, such as `parentId`
  // on an object that has more, is never written.
  const {
    description,
    gameType,
    image,
    kind,
    platformId,
    publishYear,
    reach,
    subtitle,
    thumbnail,
    title,
    updatedById,
  } = changes;
  // Before the version rules: a version of a product the server owns would
  // otherwise be told to change its parent, which refuses too.
  if (reach !== undefined && reach !== Reach.Public && product.isServerOwned) {
    throw productServerOwnedStaysPublic();
  }

  const isVersion = product.parentId !== null;
  const changesKindOrReach =
    (kind !== undefined && kind !== product.kind) || (reach !== undefined && reach !== product.reach);

  if (isVersion) {
    // A version's platform and game type are null, so any value is a new one.
    if (
      changesKindOrReach ||
      (platformId !== undefined && platformId !== product.platformId) ||
      (gameType !== undefined && gameType !== null)
    ) {
      throw productVersionFollowsParent();
    }
  } else if (platformId === null) {
    await assertNoPlaysLink(tx, id);
  } else if (platformId !== undefined) {
    await assertPlatform(tx, platformId);
  }

  const updated = await tx.product.update({
    where: { id },
    data: {
      description,
      gameType,
      image,
      kind,
      platformId,
      publishYear,
      reach,
      subtitle,
      thumbnail,
      title,
      updatedById,
    },
  });

  // Values the product already has are its versions' too, so there is nothing to write.
  if (!isVersion && changesKindOrReach) {
    await tx.product.updateMany({ where: { parentId: id }, data: { kind, reach, updatedById } });
  }

  return updated;
}

/**
 * Deletes a product and its live versions, by their tombstones (#1577). The
 * rows stay, so an entry or copy that names one still says what it is to its
 * owner. Deleting a version leaves its product and the other versions.
 */
export async function softDeleteProduct(tx: Prisma.TransactionClient, id: string, deletedById: string): Promise<void> {
  // Before the product, which may not name this user yet.
  await lockUserKeyShare(tx, deletedById);
  await lockLiveProduct(tx, id);
  await tx.product.updateMany({
    where: { OR: [{ id }, { parentId: id }], deletedAt: null },
    data: { deletedAt: new Date(), updatedById: deletedById },
  });
}

/**
 * Locks the users the product `id` names, in id order (#1571). A user already
 * deleted leaves nothing to lock, and the read after the product lock finds
 * the product no longer naming them.
 */
async function lockStampedUsers(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const stamps = await tx.product.findUnique({
    where: { id },
    select: { createdById: true, updatedById: true },
  });
  const userIds = new Set([stamps?.createdById, stamps?.updatedById].filter((userId) => typeof userId === 'string'));

  for (const userId of [...userIds].sort()) {
    await lockUserKeyShare(tx, userId);
  }
}

/** The locked product, refused when it is a version, which has no links of its own (#1571). */
async function lockLinkableProduct(tx: Prisma.TransactionClient, id: string): Promise<LockedProduct> {
  const product = await lockLiveProduct(tx, id);
  if (product.parentId !== null) {
    throw productVersionHasNoLinks();
  }

  return product;
}

async function assertNoPlaysLink(tx: Prisma.TransactionClient, productId: string): Promise<void> {
  const plays = await tx.productGame.count({ where: { productId, role: 'Plays' } });
  if (plays > 0) {
    throw productPlatformRequired();
  }
}

/** Picking one of two roles for a game would be a guess (#1571). */
function assertOneLinkPerGame(links: readonly ProductLinkInput[]): void {
  const seen = new Set<string>();
  for (const { gameId } of links) {
    if (seen.has(gameId)) {
      throw productGameLinkedTwice(gameId);
    }

    seen.add(gameId);
  }
}

/**
 * The live games among `gameIds`, each locked `FOR KEY SHARE` in id order until
 * the transaction ends (#1571). Games are hard-deleted: unlocked, one could go
 * between this check and the link's insert, which would then fail on its
 * foreign key. `FOR KEY SHARE` makes that delete wait. A delete that got there
 * first is waited for, and its row is not among those returned.
 */
export async function lockLiveGames(tx: Prisma.TransactionClient, gameIds: readonly string[]): Promise<Set<string>> {
  if (gameIds.length === 0) {
    return new Set();
  }

  const games = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "games"
    WHERE "id" IN (${Prisma.join(gameIds)}) AND "deleted_at" IS NULL
    ORDER BY "id"
    FOR KEY SHARE
  `;

  return new Set(games.map(({ id }) => id));
}

/** Refuses a game that is missing or deleted, and locks the others (#1571). */
async function assertLiveGames(tx: Prisma.TransactionClient, gameIds: readonly string[]): Promise<void> {
  const found = await lockLiveGames(tx, gameIds);
  const missing = gameIds.find((id) => !found.has(id));
  if (missing !== undefined) {
    throw productGameNotFound(missing);
  }
}

async function assertLanguageTags(tx: Prisma.TransactionClient, languageTagIds: readonly string[]): Promise<void> {
  if (languageTagIds.length === 0) {
    return;
  }

  const tags = await tx.languageTag.findMany({ where: { id: { in: [...languageTagIds] } }, select: { id: true } });
  const found = new Set(tags.map(({ id }) => id));
  const missing = languageTagIds.find((id) => !found.has(id));
  if (missing !== undefined) {
    throw productLanguageNotFound(missing);
  }
}

/**
 * The platform a new product is on. Tabletop when none is named: the seed
 * always ships it, so a missing row is a server fault and is left to throw,
 * never a product with no platform (#1571).
 */
async function platformFor(
  tx: Prisma.TransactionClient,
  platformId: string | null | undefined,
): Promise<string | null> {
  if (platformId === null) {
    return null;
  }

  if (platformId === undefined) {
    const tabletop = await tx.platform.findUniqueOrThrow({
      where: { slug: TABLETOP_PLATFORM_SLUG },
      select: { id: true },
    });

    return tabletop.id;
  }

  await assertPlatform(tx, platformId);

  return platformId;
}

async function assertPlatform(tx: Prisma.TransactionClient, platformId: string): Promise<void> {
  const platform = await tx.platform.findUnique({ where: { id: platformId }, select: { id: true } });
  if (platform === null) {
    throw productPlatformNotFound(platformId);
  }
}
