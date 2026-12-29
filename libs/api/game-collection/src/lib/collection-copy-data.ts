import type { CollectionCopy, DatePrecision, GameCondition, GameRemovalReason, Prisma } from '@bge/database';
import {
  foreignKeyIdentity,
  GameMedium,
  identifiesConstraint,
  isPrismaForeignKeyConstraintError,
  SHOWABLE_PRODUCT,
} from '@bge/database';
import type { CodedHttpException } from '@bge/i18n';
import type { OwnerCopyRow } from './collection-row';
import { OWNED_COPY, OWNER_COPY_SELECT } from './collection-row';
import type { CollectionCopyDescriptionDto } from './dto/create-collection-copy.dto';
import {
  conditionOnDigital,
  copyLimitReached,
  productVersionNotFound,
  releaseNeedsGame,
  releaseNotFound,
  releasePlatformMismatch,
  storeNotFound,
  storeOnPhysical,
  storeRetired,
  versionNeedsProduct,
} from './game-collection.errors';
import type { Money } from './values/money';
import { assertKnownCurrency } from './values/money';
import type { PartialDate } from './values/partial-date';
import {
  assertRemovalAfterAcquisition,
  defaultRemovalDate,
  partialDateFromColumns,
  sentDate,
} from './values/partial-date';

/**
 * The most copies one collection entry holds that the user still owns
 * (#1231). Removed and taken-back copies don't count: each removal and
 * acquisition again adds a copy, and no route deletes one, so counting them
 * would one day refuse the game for good.
 */
export const COLLECTION_COPY_LIMIT = 100;

/**
 * What a copy belongs to: the entry's medium decides whether it has a
 * condition, its platform game which releases it may be, and its product which
 * versions (#1573). One of the last two is null.
 */
export interface CopyEntry {
  medium: GameMedium;
  platformGameId: string | null;
  productId: string | null;
}

/**
 * What a user says about a copy, adding or editing it (#1231): each field of
 * {@link CollectionCopyDescriptionDto}, left out when not said, null when said
 * to be unknown.
 */
export type CopyDescription = {
  [K in keyof CollectionCopyDescriptionDto]?: CollectionCopyDescriptionDto[K] | null;
};

/** The columns of a copy that describe it, as {@link copyColumns} writes them (#1231). */
export interface CopyColumns {
  acquiredFrom: string | null;
  acquiredOn: Date | null;
  acquiredOnPrecision: DatePrecision | null;
  condition: GameCondition | null;
  currentValueAmount: number | null;
  currentValueCurrency: string | null;
  note: string | null;
  pricePaidAmount: number | null;
  pricePaidCurrency: string | null;

  /** Which version of the entry's product the copy is (#1573). */
  productVersionId: string | null;

  releaseId: string | null;

  /** Where a digital copy was bought (#933). */
  storeId: string | null;
}

/** How {@link copyColumns} judges what a write says about a copy (#933). */
export interface CopyColumnsOptions {
  /**
   * The one store the write may name though retired since. An edit passes the
   * store the copy names now, so sending it back unchanged passes; a restore
   * passes the store the revision names, the user's own history. Null or left
   * out for an add, which names no store yet. A sync that sets its key's store
   * (#936) passes that store here too, since a sync still writes its store
   * after a server admin retires it (#933).
   */
  acceptRetiredStoreId?: string | null;

  /**
   * The product version the copy names now, for an edit (#1573). Sending it
   * back unchanged passes, though it was deleted or made private since. Null
   * or left out for an add, which names no version yet.
   */
  keepVersionId?: string | null;

  /**
   * The actor's composed Product read rule: a version newly put on a copy must
   * be one they can read (#1573). Owning the product doesn't open the versions
   * added to it since.
   */
  readable: Prisma.ProductWhereInput;
}

/** A copy nothing is known about (#1231). */
const UNKNOWN_COPY: CopyColumns = {
  acquiredFrom: null,
  acquiredOn: null,
  acquiredOnPrecision: null,
  condition: null,
  currentValueAmount: null,
  currentValueCurrency: null,
  note: null,
  pricePaidAmount: null,
  pricePaidCurrency: null,
  productVersionId: null,
  releaseId: null,
  storeId: null,
};

/**
 * The columns of a new copy, from what the user said about it (#1231). A
 * field left out, or sent as null, is unknown. Refuses what
 * {@link copyColumns} refuses.
 */
export async function copyCreateData(
  tx: Prisma.TransactionClient,
  dto: CopyDescription,
  entry: CopyEntry,
  now: Date,
  options: CopyColumnsOptions,
): Promise<Prisma.CollectionCopyUncheckedCreateWithoutEntryInput> {
  return { ...UNKNOWN_COPY, ...(await copyColumns(tx, dto, entry, now, options)) };
}

/**
 * The columns for what the user said about a copy, adding or editing it
 * (#1231): only the fields `dto` names, so an edit leaves the rest as they
 * are, and a field sent as null clears. Refuses:
 *
 * - a price in a currency ISO 4217 doesn't list (`COLLECTION_CURRENCY_UNKNOWN`);
 * - a condition on a digital copy (`COLLECTION_CONDITION_DIGITAL`);
 * - an acquisition on a day that is today nowhere yet (`COLLECTION_DATE_IN_FUTURE`);
 * - a release that doesn't exist (`GAME_RELEASE_NOT_FOUND`), or that belongs
 *   to another platform game (`COLLECTION_RELEASE_PLATFORM_MISMATCH`), and any
 *   release on a copy of a product (`COLLECTION_RELEASE_NEEDS_GAME`, #1573);
 * - a product version on a copy of a game (`COLLECTION_VERSION_NEEDS_PRODUCT`),
 *   or one the copy may not name (`PRODUCT_VERSION_NOT_FOUND`, #1573);
 * - a store on a physical copy (`COLLECTION_STORE_PHYSICAL`, #933);
 * - a store that doesn't exist (`STORE_NOT_FOUND`), or that is retired, unless
 *   it is `options.acceptRetiredStoreId`, the one the copy names already or a
 *   restored revision names (`STORE_RETIRED`, #933).
 *
 * The acquisition date has already passed the DTO's `@IsPartialDate()`, so it
 * parses. The release, the product version and the store are read through
 * `tx`, in the write's transaction.
 */
export async function copyColumns(
  tx: Prisma.TransactionClient,
  dto: CopyDescription,
  entry: CopyEntry,
  now: Date,
  options: CopyColumnsOptions,
): Promise<Partial<CopyColumns>> {
  const columns: Partial<CopyColumns> = {};

  if (dto.pricePaid !== undefined) {
    const pricePaid = moneyOf(dto.pricePaid);
    columns.pricePaidAmount = pricePaid?.amount ?? null;
    columns.pricePaidCurrency = pricePaid?.currency ?? null;
  }

  if (dto.currentValue !== undefined) {
    const currentValue = moneyOf(dto.currentValue);
    columns.currentValueAmount = currentValue?.amount ?? null;
    columns.currentValueCurrency = currentValue?.currency ?? null;
  }

  if (dto.condition !== undefined) {
    if (dto.condition !== null && entry.medium === GameMedium.Digital) {
      throw conditionOnDigital();
    }

    columns.condition = dto.condition;
  }

  if (dto.storeId !== undefined) {
    if (dto.storeId !== null) {
      if (entry.medium !== GameMedium.Digital) {
        throw storeOnPhysical();
      }

      await assertStoreChoosable(tx, dto.storeId, options.acceptRetiredStoreId ?? null);
    }

    columns.storeId = dto.storeId;
  }

  if (dto.acquiredOn !== undefined) {
    const acquired = sentDate(dto.acquiredOn, now, 'acquiredOn');
    columns.acquiredOn = acquired?.on ?? null;
    columns.acquiredOnPrecision = acquired?.precision ?? null;
  }

  if (dto.releaseId !== undefined) {
    if (dto.releaseId !== null) {
      if (entry.platformGameId === null) {
        throw releaseNeedsGame();
      }

      await assertReleaseBelongsTo(tx, dto.releaseId, entry.platformGameId);
    }

    columns.releaseId = dto.releaseId;
  }

  if (dto.productVersionId !== undefined) {
    if (dto.productVersionId !== null) {
      if (entry.productId === null) {
        throw versionNeedsProduct();
      }

      await assertVersionOf(tx, dto.productVersionId, entry.productId, {
        keep: options.keepVersionId ?? null,
        readable: options.readable,
      });
    }

    columns.productVersionId = dto.productVersionId;
  }

  if (dto.acquiredFrom !== undefined) {
    columns.acquiredFrom = dto.acquiredFrom;
  }

  if (dto.note !== undefined) {
    columns.note = dto.note;
  }

  return columns;
}

/**
 * Refuses one more owned copy on an entry whose user owns
 * {@link COLLECTION_COPY_LIMIT} of its copies already
 * (`COLLECTION_COPY_LIMIT_REACHED`, #1231): an added copy, or one a restore or
 * an undone take-back makes owned again. Run it under the entry's lock, so
 * two of them can't both pass it.
 */
export async function assertCopyRoom(tx: Prisma.TransactionClient, entryId: string): Promise<void> {
  const held = await tx.collectionCopy.count({ where: { entryId, ...OWNED_COPY } });

  if (held >= COLLECTION_COPY_LIMIT) {
    throw copyLimitReached(COLLECTION_COPY_LIMIT);
  }
}

/**
 * Adds one copy to an entry that exists, as the user described it (#1231):
 * the copy route's add, and the add that acquires a removed entry again.
 * Under the entry's lock, the room is checked first, then the description,
 * then the copy is written, keyed by `clientRequestId` when the client sent
 * one. Answers the copy in the entry owner's shape.
 *
 * A release or product version read by {@link copyColumns} can still go
 * before the insert; its failure then answers as one never there does
 * ({@link writingEdition}).
 */
export async function addCopy(
  tx: Prisma.TransactionClient,
  entry: CopyEntry & { id: string },
  description: CopyDescription,
  now: Date,
  options: CopyColumnsOptions,
  clientRequestId?: string,
): Promise<OwnerCopyRow> {
  await assertCopyRoom(tx, entry.id);
  const data = await copyCreateData(tx, description, entry, now, options);

  return writingEdition(description, () =>
    tx.collectionCopy.create({
      data: { entryId: entry.id, ...data, ...(clientRequestId === undefined ? {} : { clientRequestId }) },
      select: OWNER_COPY_SELECT,
    }),
  );
}

/**
 * The copy of the entry made under `clientRequestId`, in any state, or null
 * (#252). The copy route's add and the entry add share the entry's keys, so
 * each finds what the other made (#1613). Run it under the entry's lock, so a
 * repeat that waited for the first attempt finds its copy.
 */
export async function copyUnderKey(
  tx: Prisma.TransactionClient,
  entryId: string,
  clientRequestId: string,
): Promise<OwnerCopyRow | null> {
  return tx.collectionCopy.findUnique({
    where: { entryId_clientRequestId: { entryId, clientRequestId } },
    select: OWNER_COPY_SELECT,
  });
}

/** What a removal is checked against: the copy's acquisition (#1231). */
type RemovalCheckSource = Pick<CollectionCopy, 'acquiredOn' | 'acquiredOnPrecision'>;

/**
 * The date `copy`'s removal records (#1231): the one the user gave, or, when
 * they gave none, today in UTC or the copy's later acquisition day
 * ({@link defaultRemovalDate}). Decided per copy, for one copy or each copy
 * of the entry.
 */
export function removalOf(copy: RemovalCheckSource, given: PartialDate | null, now: Date): PartialDate {
  return given ?? defaultRemovalDate(partialDateFromColumns(copy.acquiredOn, copy.acquiredOnPrecision), now);
}

/**
 * Refuses the removal of `copy` dated `removal` when it ends before the copy
 * was acquired (`COLLECTION_DATE_ORDER`, #1231): the check every removal of a
 * copy makes, one copy or the whole entry.
 */
export function assertRemovableOn(copy: RemovalCheckSource, removal: PartialDate): void {
  assertRemovalAfterAcquisition(partialDateFromColumns(copy.acquiredOn, copy.acquiredOnPrecision), removal);
}

/**
 * What a user's removal of a copy writes (#1231): when it was recorded, the
 * date it happened, at its precision, and its reason. A removal is the user's
 * word on the copy, so it stamps `editedByUserAt`, and a sync leaves the
 * removed copy as it is.
 */
export function copyRemovalData(
  removal: PartialDate,
  reason: GameRemovalReason | null | undefined,
  stamp: Date,
): Prisma.CollectionCopyUpdateManyMutationInput {
  return {
    removedAt: stamp,
    removedOn: removal.on,
    removedOnPrecision: removal.precision,
    removeReason: reason ?? null,
    editedByUserAt: stamp,
  };
}

/**
 * The rule that a copy's release exists and is a release of its entry's
 * platform game, in every spelling a P2003 identity reports it (see
 * `identifiesConstraint`): the trigger that checks both names itself, and the
 * release's foreign key by its name, its column and its Prisma field (#1231).
 */
const COPY_RELEASE_SPELLINGS = [
  ['collection_copies_release_match'],
  ['collection_copies_release_id_fkey'],
  ['release_id'],
  ['releaseId'],
] as const;

/**
 * The rule that a copy's product version exists and is a version of its
 * entry's product, spelled as {@link COPY_RELEASE_SPELLINGS} spells the
 * release's (#1573).
 */
const COPY_VERSION_SPELLINGS = [
  ['collection_copies_product_version_match'],
  ['collection_copies_product_version_id_fkey'],
  ['product_version_id'],
  ['productVersionId'],
] as const;

/** Which edition of its entry's game, or version of its product, a copy write names (#1573). */
export type NamedEdition = Pick<CopyDescription, 'productVersionId' | 'releaseId'>;

/**
 * The refusal for a copy write that `error` says failed on the release or the
 * product version it names, gone since it was read (#1231, #1573). Null when
 * it failed on something else, or on a constraint that can't be named.
 */
export function vanishedEdition(
  error: unknown,
  { productVersionId, releaseId }: NamedEdition,
): CodedHttpException | null {
  const identity = foreignKeyIdentity(error);

  if (releaseId != null && identifiesConstraint(identity, ...COPY_RELEASE_SPELLINGS)) {
    return releaseNotFound(releaseId);
  }

  if (productVersionId != null && identifiesConstraint(identity, ...COPY_VERSION_SPELLINGS)) {
    return productVersionNotFound(productVersionId);
  }

  return null;
}

/**
 * Runs a copy write that may set the release or the product version `named`
 * (#1231, #1573). Each was read first, without a lock, so it can go before
 * the write; the write's foreign key then fails, and answers
 * `GAME_RELEASE_NOT_FOUND` or `PRODUCT_VERSION_NOT_FOUND`, as one never there
 * does, rather than a 500.
 *
 * A version is deleted by stamping it, which its foreign key never sees, so a
 * write racing that goes through; only a version whose row goes fails here.
 *
 * A failure whose constraint can't be named counts as the one the write sets:
 * a copy names a release or a version, never both, and written under its
 * entry's lock it has no other reference that can go meanwhile, as the entry's
 * row is held.
 */
export async function writingEdition<T>(named: NamedEdition, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isPrismaForeignKeyConstraintError(error)) {
      throw error;
    }

    const vanished = vanishedEdition(error, named);

    if (vanished !== null) {
      throw vanished;
    }

    if (foreignKeyIdentity(error).source === 'unknown') {
      if (named.releaseId != null) {
        throw releaseNotFound(named.releaseId);
      }

      if (named.productVersionId != null) {
        throw productVersionNotFound(named.productVersionId);
      }
    }

    throw error;
  }
}

/** A price as sent, its currency checked against ISO 4217; null when none was sent (#1231). */
function moneyOf(money: Money | null | undefined): Money | null {
  if (money == null) {
    return null;
  }

  assertKnownCurrency(money.currency);

  return { amount: money.amount, currency: money.currency };
}

/**
 * Refuses a release that doesn't exist (`GAME_RELEASE_NOT_FOUND`), or that is
 * a release of another platform game than the entry's
 * (`COLLECTION_RELEASE_PLATFORM_MISMATCH`, #1231).
 */
async function assertReleaseBelongsTo(
  tx: Prisma.TransactionClient,
  releaseId: string,
  platformGameId: string,
): Promise<void> {
  const release = await tx.gameRelease.findUnique({
    where: { id: releaseId },
    select: { platformGameId: true },
  });

  if (!release) {
    throw releaseNotFound(releaseId);
  }

  if (release.platformGameId !== platformGameId) {
    throw releasePlatformMismatch(releaseId, platformGameId);
  }
}

/**
 * Refuses a version that isn't one of the entry's product, or, unless it is
 * `keep`, the version the copy names already, one that is deleted or that
 * `readable` doesn't let the actor read (`PRODUCT_VERSION_NOT_FOUND`, #1573).
 * A copy keeps its version whatever happens to it since, but none newly
 * chooses one the actor couldn't open.
 */
async function assertVersionOf(
  tx: Prisma.TransactionClient,
  versionId: string,
  productId: string,
  { keep, readable }: { readonly keep: string | null; readonly readable: Prisma.ProductWhereInput },
): Promise<void> {
  const version = await tx.product.findFirst({
    where: {
      AND: [{ id: versionId, parentId: productId }, ...(versionId === keep ? [] : [SHOWABLE_PRODUCT, readable])],
    },
    select: { id: true },
  });

  if (version === null) {
    throw productVersionNotFound(versionId);
  }
}

/**
 * Refuses a store that doesn't exist (`STORE_NOT_FOUND`), or a retired one
 * other than `acceptRetiredStoreId`, the one the copy names already or a
 * restored revision names (`STORE_RETIRED`, #933): a copy keeps a store
 * retired since, and a restore puts one back, but none newly chooses one.
 *
 * The store is read without a lock. A server admin who retires it meanwhile may
 * commit after this read, and the copy then names a store retired a moment
 * before, as any copy that named it before its retirement does. A store is
 * never deleted, so the write's foreign key can't fail on it.
 */
async function assertStoreChoosable(
  tx: Prisma.TransactionClient,
  storeId: string,
  acceptRetiredStoreId: string | null,
): Promise<void> {
  const store = await tx.store.findUnique({ where: { id: storeId }, select: { name: true, retiredAt: true } });

  if (!store) {
    throw storeNotFound(storeId);
  }

  if (store.retiredAt !== null && storeId !== acceptRetiredStoreId) {
    throw storeRetired(store.name);
  }
}
