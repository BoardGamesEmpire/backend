import type { ProductSummary, WishlistPriority } from '@bge/database';
import {
  Action,
  constraintIdentity,
  DatabaseService,
  identifiesConstraint,
  isPrismaDependentRecordNotFoundError,
  isPrismaForeignKeyConstraintError,
  isPrismaUniqueConstraintError,
  ListKind,
  Prisma,
  readShownProducts,
  ResourceType,
  SHOWABLE_PRODUCT,
} from '@bge/database';
import type { CodedHttpException } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, resolveActingUserIdOrNull, ScopeComposer } from '@bge/permissions';
import { PaginatedRows, PaginationQueryDto, pickDefined } from '@bge/shared';
import { Injectable, Logger } from '@nestjs/common';
import { CreateListEntryDto, ListEntryDto, ReorderListEntriesDto, UpdateListEntryDto } from './dto';
import type { ListEntryProduct, ListEntryProductVersion, ListEntryRow } from './list-entry-row';
import { LIST_ENTRY_SELECT, ListEntryEntity } from './list-entry-row';
import { isSameIdSet, renumber } from './list-order';
import { LIST_MAX_ENTRIES } from './list.constants';
import {
  gameNotFound,
  gameReleaseNotFound,
  listEntryExists,
  listEntryNamesVersion,
  listEntryNotFound,
  listEntryOneTarget,
  listEntryOrderStale,
  listEntryReleaseMismatch,
  listEntryReleaseNeedsPlatformGame,
  listEntryVersionNeedsProduct,
  listFull,
  listNotFound,
  listPriorityWishlistOnly,
  nothingToUpdate,
  platformGameNotFound,
  productNotFound,
  productVersionNotFound,
} from './list.errors';

/** The order a list's owner chose; `id` breaks ties so a page never reshuffles. */
const LIST_ENTRY_ORDER = [{ position: 'asc' }, { id: 'asc' }] satisfies Prisma.ListEntryOrderByWithRelationInput[];

/**
 * The three uniques that keep a game, a platform game and a product to one
 * entry per list, in every spelling a P2002 identity reports them (see
 * `identifiesConstraint`): the index names Prisma gave them, the raw columns,
 * and the Prisma fields.
 */
const LIST_ENTRY_UNIQUE_SPELLINGS = [
  ['list_entries_list_id_game_id_key'],
  ['list_entries_list_id_platform_game_id_key'],
  ['list_entries_list_id_product_id_key'],
  ['list_id', 'game_id'],
  ['list_id', 'platform_game_id'],
  ['list_id', 'product_id'],
  ['listId', 'gameId'],
  ['listId', 'platformGameId'],
  ['listId', 'productId'],
] as const;

/** What a new entry names: a game on any platform, one platform game, or a product. */
type EntryTarget =
  | { readonly gameId: string; readonly platformGameId?: never; readonly productId?: never }
  | { readonly gameId?: never; readonly platformGameId: string; readonly productId?: never }
  | { readonly gameId?: never; readonly platformGameId?: never; readonly productId: string };

/**
 * The one thing a new entry names, or `LIST_ENTRY_ONE_TARGET` (#1241, #1573).
 * A JSON `null` names nothing, as an omitted id does. The database's
 * `list_entries_one_target` holds the same rule; checking it here first means
 * a client never meets that refusal.
 */
function targetOf({ gameId, platformGameId, productId }: CreateListEntryDto): EntryTarget {
  const named: EntryTarget[] = [];
  if (gameId != null) {
    named.push({ gameId });
  }

  if (platformGameId != null) {
    named.push({ platformGameId });
  }

  if (productId != null) {
    named.push({ productId });
  }

  if (named.length !== 1) {
    throw listEntryOneTarget();
  }

  return named[0];
}

/** Named field by field, so no column of the shared summary ships by default (#460). */
function toEntryProduct(product: ProductSummary): ListEntryProduct {
  return {
    id: product.id,
    title: product.title,
    subtitle: product.subtitle,
    image: product.image,
    thumbnail: product.thumbnail,
    publishYear: product.publishYear,
    kind: product.kind,
    gameType: product.gameType,
    platform: product.platform,
  };
}

function toEntryProductVersion({ id, title, format, publishYear }: ProductSummary): ListEntryProductVersion {
  return { id, title, format, publishYear };
}

/**
 * A list's entries: a game on any platform, one platform game or a product, in
 * the order the list's owner chose, with a priority on the wishlist alone
 * (#1241, #1573).
 *
 * Every write is one interactive transaction that first touches the list's
 * row under the `update:list` ceiling ({@link lockList}). The touch is an
 * UPDATE, so it takes the row's lock until the transaction ends, and every
 * entry writer on one list waits its turn behind it. That is what makes the
 * append position, `LIST_FULL` and the reorder's check against the list's
 * entries exact: no other add, update, remove or reorder on the list can land
 * between this writer's reads and its write. Only cascades bypass it: an entry
 * goes with its game or platform game, and the reorder answers that with
 * `LIST_ORDER_STALE` too.
 */
@Injectable()
export class ListEntryService {
  private readonly logger = new Logger(ListEntryService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * One page of a list's entries, in order. The list is read under the list
   * read ceiling, which also records the `List` scope `paginated()` checks; a
   * list the actor can't see is a 404 and its entries are never returned
   * (#1241).
   *
   * The entries are a top-level read by `listId`, not a relation filter under
   * the list: Prisma drops a deny-all ceiling inside one
   * (docs/agents/gotchas.md). The list, the rows, the count and the products
   * the rows name share one REPEATABLE READ snapshot, so a list made Private
   * or deleted mid-read is never answered with entries from after the change,
   * and the total never disagrees with the rows (#230).
   */
  async list(listId: string, pagination: PaginationQueryDto): Promise<PaginatedRows<ListEntryDto>> {
    const where = { listId } satisfies Prisma.ListEntryWhereInput;

    return this.db.$transaction(
      async (tx) => {
        const list = await tx.list.findFirst({
          where: this.scopeComposer.compose(ResourceType.List, Action.read, { id: listId }),
          select: { userId: true },
        });

        if (!list) {
          throw listNotFound(listId);
        }

        const rows = await tx.listEntry.findMany({
          where,
          select: LIST_ENTRY_SELECT,
          orderBy: LIST_ENTRY_ORDER,
          skip: pagination.skip,
          take: pagination.pageSize,
        });
        const total = await tx.listEntry.count({ where });

        return { rows: await this.entriesWithProducts(tx, list.userId, rows), total };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Put a game, a platform game or a product at the end of a list. The actor
   * must be able to read the game (a platform game's game, for a platform
   * game) or the product, and the version when one is named. Each rule the
   * database also holds is checked first, so a client meets a coded refusal
   * rather than the database's (#1241, #1573). Behind the list's lock, the
   * count and the last position are exact.
   */
  async add(listId: string, dto: CreateListEntryDto): Promise<ListEntryDto> {
    const { releaseId, productVersionId, note, priority } = dto;
    const target = targetOf(dto);

    if (releaseId != null && target.platformGameId === undefined) {
      throw listEntryReleaseNeedsPlatformGame();
    }

    if (productVersionId != null && target.productId === undefined) {
      throw listEntryVersionNeedsProduct();
    }

    return this.db.$transaction(async (tx) => {
      const { kind, userId } = await this.lockList(tx, listId);
      this.assertPriorityFits(kind, priority);

      await this.assertTargetReadable(tx, target);
      if (releaseId != null && target.platformGameId !== undefined) {
        await this.assertReleaseBelongsTo(tx, releaseId, target.platformGameId);
      }

      if (productVersionId != null && target.productId !== undefined) {
        await this.assertVersionReadable(tx, productVersionId, target.productId);
      }

      const held = await tx.listEntry.aggregate({
        where: { listId },
        _count: { _all: true },
        _max: { position: true },
      });

      if (held._count._all >= LIST_MAX_ENTRIES) {
        throw listFull(LIST_MAX_ENTRIES);
      }

      const position = (held._max.position ?? -1) + 1;
      let row: ListEntryRow;
      try {
        row = await tx.listEntry.create({
          data: { listId, ...target, releaseId, productVersionId, note, priority, position },
          select: LIST_ENTRY_SELECT,
        });
      } catch (error) {
        throw this.addFailure(error, target);
      }

      return this.entryWithProduct(tx, userId, row);
    });
  }

  /**
   * Patch an entry's note, priority, release or product version. Omitted
   * fields are preserved and an explicit `null` clears one. A release is
   * checked against the entry's own platform game and a version against its
   * product, read within the list, so a client never meets the database's
   * refusal (#1241, #1573).
   *
   * Only a version the entry doesn't name yet must be readable: one it already
   * names stays, even once deleted or hidden, so a client may send it back.
   */
  async update(listId: string, entryId: string, dto: UpdateListEntryDto): Promise<ListEntryDto> {
    const data = pickDefined(dto);
    if (Object.keys(data).length === 0) {
      throw nothingToUpdate();
    }

    return this.db.$transaction(async (tx) => {
      const { kind, userId } = await this.lockList(tx, listId);
      this.assertPriorityFits(kind, data.priority);

      if (data.releaseId != null || data.productVersionId != null) {
        const entry = await tx.listEntry.findUnique({
          where: { id: entryId, listId },
          select: { platformGameId: true, productId: true, productVersionId: true },
        });

        if (!entry) {
          throw listEntryNotFound(entryId);
        }

        if (data.releaseId != null) {
          if (entry.platformGameId === null) {
            throw listEntryReleaseNeedsPlatformGame();
          }

          await this.assertReleaseBelongsTo(tx, data.releaseId, entry.platformGameId);
        }

        if (data.productVersionId != null) {
          if (entry.productId === null) {
            throw listEntryVersionNeedsProduct();
          }

          if (data.productVersionId !== entry.productVersionId) {
            await this.assertVersionReadable(tx, data.productVersionId, entry.productId);
          }
        }
      }

      let row: ListEntryRow;
      try {
        row = await tx.listEntry.update({ where: { id: entryId, listId }, data, select: LIST_ENTRY_SELECT });
      } catch (error) {
        throw this.mapMissingToNotFound(error, entryId);
      }

      return this.entryWithProduct(tx, userId, row);
    });
  }

  /**
   * Take an entry off a list. The positions after it keep their gap: the
   * order only compares them, and the next reorder renumbers from 0.
   */
  async remove(listId: string, entryId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.lockList(tx, listId);

      try {
        await tx.listEntry.delete({ where: { id: entryId, listId } });
      } catch (error) {
        throw this.mapMissingToNotFound(error, entryId);
      }
    });
  }

  /**
   * Put a list's entries in the order given: positions 0..n-1. The request
   * must name exactly the entries the list holds, compared as sets, or
   * nothing is written and the answer is `LIST_ORDER_STALE` (#1241).
   *
   * Behind the list's lock no other entry writer can add or remove one
   * between the check and the write, and every position is written in one
   * statement, so the reorder lands whole or not at all. A cascade from a
   * deleted game can still take an entry in between; the statement then
   * renumbers fewer rows than it was given, and that is the same stale order.
   */
  async reorder(listId: string, { entryIds }: ReorderListEntriesDto): Promise<ListEntryDto[]> {
    return this.db.$transaction(async (tx) => {
      const { userId } = await this.lockList(tx, listId);

      const held = await tx.listEntry.findMany({ where: { listId }, select: { id: true } });
      const heldIds = held.map(({ id }) => id);

      if (!isSameIdSet(heldIds, entryIds)) {
        throw listEntryOrderStale();
      }

      if (entryIds.length > 0) {
        const renumbered = await tx.$executeRaw(renumber('entries', listId, entryIds, new Date()));

        if (renumbered !== entryIds.length) {
          throw listEntryOrderStale();
        }
      }

      const rows = await tx.listEntry.findMany({
        where: { listId },
        select: LIST_ENTRY_SELECT,
        orderBy: LIST_ENTRY_ORDER,
      });

      return this.entriesWithProducts(tx, userId, rows);
    });
  }

  /** {@link entriesWithProducts} for the one entry a write answers. */
  private async entryWithProduct(
    tx: Prisma.TransactionClient,
    ownerId: string,
    row: ListEntryRow,
  ): Promise<ListEntryDto> {
    const [entry] = await this.entriesWithProducts(tx, ownerId, [row]);

    return entry;
  }

  /**
   * `rows` of `ownerId`'s list as the routes send them, each with its product
   * and version as the reader may see them (#1573). The list's owner sees what
   * they put on it whatever has happened to it since; anyone else sees a
   * product only while they may read it, and otherwise a row that names none
   * of it.
   */
  private async entriesWithProducts(
    tx: Prisma.TransactionClient,
    ownerId: string,
    rows: readonly ListEntryRow[],
  ): Promise<ListEntryDto[]> {
    const ownRow = ownerId === resolveActingUserIdOrNull(this.abilityService);
    const shown = await readShownProducts(
      tx,
      rows.flatMap(({ productId, productVersionId }) =>
        [productId, productVersionId].filter((id) => id !== null).map((id) => ({ ownRow, productId: id })),
      ),
      this.scopeComposer.compose(ResourceType.Product, Action.read, {}),
    );

    return rows.map((row) => {
      const product = row.productId === null ? null : shown({ ownRow, productId: row.productId });
      const version =
        product === null || row.productVersionId === null ? null : shown({ ownRow, productId: row.productVersionId });

      return {
        ...row,
        entity: row.productId === null ? ListEntryEntity.Game : ListEntryEntity.Product,
        product: product && toEntryProduct(product),
        productId: product?.id ?? null,
        productVersion: version && toEntryProductVersion(version),
        productVersionId: version?.id ?? null,
      };
    });
  }

  /**
   * Touches the list's row under the `update:list` ceiling, inside the
   * given transaction, and returns the list's kind and owner. A list the
   * actor can't write matches no row: 404, as a missing one is.
   *
   * The touch is the lock every entry writer takes first: an UPDATE holds the
   * row until the transaction ends, so writers on one list run one at a time,
   * and each one's reads see what the one before it wrote. It also marks the
   * list as changed, since its entries are part of it.
   */
  private async lockList(tx: Prisma.TransactionClient, listId: string): Promise<{ kind: ListKind; userId: string }> {
    try {
      return await tx.list.update({
        where: {
          id: listId,
          // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.List, Action.update),
        },
        data: { updatedAt: new Date() },
        select: { kind: true, userId: true },
      });
    } catch (error) {
      if (isPrismaDependentRecordNotFoundError(error)) {
        throw listNotFound(listId);
      }

      throw error;
    }
  }

  /** A priority is the wishlist's alone; clearing one (`null`) is no priority, so any list takes it. */
  private assertPriorityFits(kind: ListKind, priority: WishlistPriority | null | undefined): void {
    if (priority != null && kind !== ListKind.Wishlist) {
      throw listPriorityWishlistOnly();
    }
  }

  /**
   * The actor may put on a list only what they could read: a game, a platform
   * game's game, or a product that is still there. A miss answers as what the
   * entry named, missing or not theirs to see alike. Each read is top-level,
   * since a ceiling inside a relation filter fails open
   * (`bge/no-nested-ceiling`).
   */
  private async assertTargetReadable(tx: Prisma.TransactionClient, target: EntryTarget): Promise<void> {
    if (target.productId !== undefined) {
      const product = await tx.product.findFirst({
        where: this.scopeComposer.compose(ResourceType.Product, Action.read, {
          id: target.productId,
          ...SHOWABLE_PRODUCT,
        }),
        select: { parentId: true },
      });

      if (!product) {
        throw this.targetNotFound(target);
      }

      if (product.parentId !== null) {
        throw listEntryNamesVersion();
      }

      return;
    }

    if (target.gameId !== undefined) {
      if (!(await this.isGameReadable(tx, target.gameId))) {
        throw this.targetNotFound(target);
      }

      return;
    }

    const platformGame = await tx.platformGame.findUnique({
      where: { id: target.platformGameId },
      select: { id: true, gameId: true },
    });

    if (!platformGame || !(await this.isGameReadable(tx, platformGame.gameId))) {
      throw this.targetNotFound(target);
    }
  }

  /** A version newly named on an entry is a live one of its product that the actor can read (#1573). */
  private async assertVersionReadable(
    tx: Prisma.TransactionClient,
    versionId: string,
    productId: string,
  ): Promise<void> {
    const version = await tx.product.findFirst({
      where: this.scopeComposer.compose(ResourceType.Product, Action.read, {
        id: versionId,
        parentId: productId,
        ...SHOWABLE_PRODUCT,
      }),
      select: { id: true },
    });

    if (!version) {
      throw productVersionNotFound(versionId);
    }
  }

  private async isGameReadable(tx: Prisma.TransactionClient, gameId: string): Promise<boolean> {
    const game = await tx.game.findFirst({
      where: this.scopeComposer.compose(ResourceType.Game, Action.read, { id: gameId, deletedAt: null }),
      select: { id: true },
    });

    return game !== null;
  }

  private targetNotFound(target: EntryTarget): CodedHttpException {
    if (target.productId !== undefined) {
      return productNotFound(target.productId);
    }

    return target.gameId !== undefined ? gameNotFound(target.gameId) : platformGameNotFound(target.platformGameId);
  }

  /**
   * A release names the platform game it belongs to. The database refuses
   * any other (the `list_entries_release_match` trigger) with free text, so
   * it is checked here first.
   */
  private async assertReleaseBelongsTo(
    tx: Prisma.TransactionClient,
    releaseId: string,
    platformGameId: string,
  ): Promise<void> {
    const release = await tx.gameRelease.findUnique({
      where: { id: releaseId },
      select: { platformGameId: true },
    });

    if (!release) {
      throw gameReleaseNotFound(releaseId);
    }

    if (release.platformGameId !== platformGameId) {
      throw listEntryReleaseMismatch(releaseId, platformGameId);
    }
  }

  /**
   * An insert's failure, as the client should hear it:
   *
   * - A unique violation on any of the entry's uniques is the game, platform
   *   game or product already on the list. One whose constraint can't be named
   *   is answered the same: the table's only other unique is its generated
   *   primary key.
   * - A foreign key violation is what the entry named going between the
   *   readability read and the insert: games and platform games are read
   *   without a lock, and a release goes only with its platform game. A
   *   product is only ever soft-deleted. The list can't go, since this
   *   transaction holds its row.
   */
  private addFailure(error: unknown, target: EntryTarget): unknown {
    if (isPrismaUniqueConstraintError(error)) {
      const identity = constraintIdentity(error);

      if (identity.source === 'unknown' || identifiesConstraint(identity, ...LIST_ENTRY_UNIQUE_SPELLINGS)) {
        return listEntryExists();
      }

      logFailure(this.logger, `List entry insert hit an unexpected unique: ${JSON.stringify(identity)}`, error);
      return error;
    }

    if (isPrismaForeignKeyConstraintError(error)) {
      return this.targetNotFound(target);
    }

    return error;
  }

  /**
   * The write matched no entry with this id on this list: missing, or on
   * another list. Both are a 404 about the entry.
   */
  private mapMissingToNotFound(error: unknown, entryId: string): Error {
    if (isPrismaDependentRecordNotFoundError(error)) {
      return listEntryNotFound(entryId);
    }

    logFailure(this.logger, `Error mutating list entry with id ${entryId}`, error);
    return error instanceof Error ? error : new Error(String(error));
  }
}
