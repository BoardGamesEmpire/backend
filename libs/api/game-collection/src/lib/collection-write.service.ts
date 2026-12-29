import type { GameCollection, GameMedium, GameRemovalReason } from '@bge/database';
import {
  Action,
  constraintIdentity,
  DatabaseService,
  identifiesConstraint,
  isPrismaDependentRecordNotFoundError,
  lockUserKeyShare,
  Prisma,
  ResourceType,
} from '@bge/database';
import type { CollectionSupplyChange } from '@bge/event';
import { emitCollectionSupplyChanges, syncCollectionEntrySupply } from '@bge/event';
import { AbilityService, resolveActingUserIdOrNull } from '@bge/permissions';
import type { QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaService } from '@bge/quota';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OWNED_COPY, REMOVED_COPY } from './collection-row';
import { collectionEntryNotFound } from './game-collection.errors';
import type { WriteMoment } from './values/write-moment';
import { writeMoment } from './values/write-moment';

/**
 * A collection entry as {@link CollectionWriteService.lockEntry} holds it. It
 * is for a platform game or a product, so one of the two ids is null (#1573).
 */
export interface LockedEntry {
  deletedAt: Date | null;
  medium: GameMedium;
  platformGameId: string | null;
  productId: string | null;
  userId: string;
}

/**
 * What {@link CollectionWriteService.lockEntry} answers: the entry, and the
 * moment of the write holding the lock, read after the lock was granted
 * (#1592).
 */
export interface EntryLock extends WriteMoment {
  entry: LockedEntry;
}

/**
 * What one write of a collection entry did: its answer, the entry whose copies
 * it may have changed, and its moment, read under the entry's lock
 * ({@link EntryLock}) or, for a new entry, from the clock. The reconcile takes
 * its `stamp`, so every stamp the write sets itself is the same one, and the
 * sync its `now` (#1592).
 */
export interface EntryWrite<T> extends WriteMoment {
  entryId: string;

  /**
   * The reason the entry takes from this write, when the write learns it
   * only under the entry's lock (#1231): a restore of a revision that removes
   * the entry, or a correction of the reason of a copy removed with the
   * entry, by an edit or a restore. Given, it takes the place of the
   * `removeReason` handed to `run`.
   */
  removeReason?: GameRemovalReason | null;

  result: T;

  /** The soft quotas the write went past, warned of once it commits (#1933). */
  softOverages?: readonly QuotaSoftOverageEvent[];
}

/** What {@link CollectionWriteService.reconcileOwnership} did to an entry. */
export interface OwnershipReconcile {
  /** The entry's new state when it was removed or owned again, else null. */
  flipped: Pick<GameCollection, 'deletedAt' | 'id'> | null;

  /** The soft quotas an entry owned again went past (#1933). */
  softOverages: readonly QuotaSoftOverageEvent[];
}

/**
 * Writes `data` to the entry, held to the actor's `action` conditions on it
 * and to `state`, inside the write's own `where`, as `PATCH` is (#1288). A
 * miss, whether the entry is outside the conditions or not in `state`,
 * answers `COLLECTION_ENTRY_NOT_FOUND`, as one that doesn't exist does
 * (#634). The entry add, the entry removal and the copy routes share it, so
 * each holds the entry to its conditions the same way.
 */
export async function writeEntryUnder(
  tx: Prisma.TransactionClient,
  abilityService: Pick<AbilityService, 'getCurrentResourceConditions'>,
  id: string,
  action: Action,
  state: Pick<Prisma.GameCollectionWhereInput, 'deletedAt'>,
  data: Prisma.GameCollectionUncheckedUpdateInput,
): Promise<void> {
  try {
    await tx.gameCollection.update({
      where: {
        id,
        ...state,
        // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
        AND: abilityService.getCurrentResourceConditions(ResourceType.GameCollection, action),
      },
      data,
      select: { id: true },
    });
  } catch (error) {
    if (isPrismaDependentRecordNotFoundError(error)) {
      throw collectionEntryNotFound(id);
    }

    throw error;
  }
}

/**
 * Runs a keyed add, `attempt`, and runs it once more when it trips its key's
 * unique, named in every spelling a P2002 identity reports it by
 * `keySpellings` (see `identifiesConstraint`): the index name, the raw
 * columns, and the Prisma fields (#1231, #252).
 *
 * Two repeats of a keyed add wait for the entry's lock in turn, and the
 * second finds the first's row under the key. Should a repeat still trip the
 * unique, the second run, in a transaction of its own, finds the row the
 * other committed, as `createOrReplay` does: Postgres aborts the transaction
 * the violation happened in, so nothing inside it can look again.
 *
 * A violation whose constraint can't be named counts, when the add was keyed:
 * the only other unique of a copy or a rating change is its upstream
 * account's key, which no add on these routes sets. An add with no key, or a
 * violation of another unique, is rethrown, and runs once.
 */
export async function retryKeyedAdd<T>(
  attempt: () => Promise<T>,
  clientRequestId: string | undefined,
  keySpellings: readonly (readonly string[])[],
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    const identity = constraintIdentity(error);

    if (
      clientRequestId === undefined ||
      !(identity.source === 'unknown' || identifiesConstraint(identity, ...keySpellings))
    ) {
      throw error;
    }

    return attempt();
  }
}

/**
 * The one way a collection entry and its copies are written (#1231).
 *
 * An entry is removed when its last owned copy is, and owned again when it
 * has an owned copy once more, so after every write the entry's removal is
 * brought into line with its copies ({@link reconcileOwnership}), in the same
 * transaction. When that flips the entry, its offers in events follow
 * (`syncCollectionEntrySupply`, #1221): a removal pauses the nominations of
 * its game and takes it off the lineups still ahead, an acquisition resumes
 * what the removal paused. The changes are emitted once the transaction
 * commits.
 *
 * A write's first locks must be the row of the entry's user, `FOR KEY SHARE`,
 * then the entry's: {@link lockEntry}, or the add's own two, on the user and
 * the entry's identity. The user's comes first because deleting their account
 * locks it, then reaches the entry through its foreign key. A write would take
 * the two in the opposite order without it: Postgres checks a foreign key
 * again when one transaction updates a row twice, as the write and the
 * reconcile do, and the check locks the user's row.
 *
 * The sync then takes turns with every other write that changes what the entry
 * supplies, since each holds the entry's row before it reaches the events
 * (`syncCollectionEntrySupply`). The transaction keeps the
 * default isolation, READ COMMITTED: the sync relies on each of its statements
 * reading what had committed when it started.
 *
 * An entry that is new or owned again takes a place in its user's
 * `collection_entry_count` quota (#1933), in the write's transaction, and past
 * a hard quota the write is refused with 402 and changes nothing. No other
 * write asks the quota, so a user over a lowered limit still edits, rates and
 * adds copies to what they own.
 *
 * The lock order is the user's row, the entry's, then the quota's advisory
 * lock, then the rows the supply sync locks. A new entry has no row to lock,
 * so the user's keeps its insert from waiting on an account's deletion while
 * it holds the quota's lock.
 *
 * A write's moment is read under that lock or, for a new entry, from the
 * clock. Every write stamps the entry's `lastUpdated` with its moment's stamp,
 * which is later than any stamp already there, so each entry's stamps strictly
 * increase. What a write dates or judges by time, it takes from its moment's
 * clock instead, which the stamp may run ahead of (`writeMoment`, #1592).
 */
@Injectable()
export class CollectionWriteService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly eventEmitter: EventEmitter2,
    private readonly quotas: QuotaService,
  ) {}

  /**
   * Runs `write`, then {@link reconcileOwnership} on the entry it names, in
   * one transaction. When ownership flipped, the entry's offers are synced in
   * that transaction, and the changes emitted after it commits, as
   * `actingUserId`'s and begun at `initiatedAt`. Answers what `write`
   * answered.
   *
   * `initiatedAt` is when the request began, read by the caller once: one that
   * may run the write twice reads it before the first run, so the audit's
   * duration keeps the first run's wait (#1592).
   *
   * A copy removal passes its own `removeReason`, which the reconcile gives
   * the entry only when the removal removes it ({@link reconcileOwnership}).
   * A write that learns its reason only under the entry's lock names it in
   * its answer instead ({@link EntryWrite.removeReason}).
   */
  async run<T>(
    write: (tx: Prisma.TransactionClient) => Promise<EntryWrite<T>>,
    actingUserId: string | null,
    initiatedAt: Date,
    removeReason?: GameRemovalReason | null,
  ): Promise<T> {
    return this.transact(write, async (_tx, { result }) => result, actingUserId, initiatedAt, removeReason);
  }

  /**
   * {@link run} for a write whose answer is the entry itself. `write` answers
   * the id of the entry it wrote and its moment, and the answer is what `read`
   * reads of that entry after its ownership is reconciled, in the same
   * transaction, under the entry's lock: the removal or acquisition the write
   * caused shows, and no later write does (#1231).
   *
   * An entry removal passes its own `removeReason`, which the reconcile gives
   * the entry when it removes it ({@link reconcileOwnership}).
   */
  async runForRow<T>(
    write: (tx: Prisma.TransactionClient) => Promise<Omit<EntryWrite<unknown>, 'removeReason' | 'result'>>,
    read: (tx: Prisma.TransactionClient, entryId: string) => Promise<T>,
    actingUserId: string | null,
    initiatedAt: Date,
    removeReason?: GameRemovalReason | null,
  ): Promise<T> {
    return this.transact(
      async (tx) => ({ ...(await write(tx)), result: null }),
      (tx, { entryId }) => read(tx, entryId),
      actingUserId,
      initiatedAt,
      removeReason,
    );
  }

  /**
   * Locks the row of `ownerId`, the entry's user, `FOR KEY SHARE`, then the
   * entry's `FOR UPDATE`, and answers what a write checks it against: the
   * entry's owner, platform game or product, and medium, and whether it is removed.
   * With it comes the write's moment, read once the lock is held, so a write
   * that waited is dated after the wait, and its stamp later than the entry's
   * last one (#1592). Null when no entry of that user's has the id: another
   * user's entry is never locked (#1231). Make these the transaction's first
   * locks (#1221).
   */
  async lockEntry(tx: Prisma.TransactionClient, entryId: string, ownerId: string): Promise<EntryLock | null> {
    await lockUserKeyShare(tx, ownerId);

    const [locked] = await tx.$queryRaw<Array<LockedEntry & { lastUpdated: Date | null }>>(Prisma.sql`
      SELECT deleted_at AS "deletedAt", last_updated AS "lastUpdated", medium, platform_game_id AS "platformGameId", product_id AS "productId", user_id AS "userId"
      FROM game_collections
      WHERE id = ${entryId} AND user_id = ${ownerId}
      FOR UPDATE
    `);

    if (locked === undefined) {
      return null;
    }

    const { lastUpdated, ...entry } = locked;

    // Read once the lock is held, so a write that waited stamps after the
    // holder it waited for (#1592).
    return { entry, ...writeMoment(lastUpdated) };
  }

  /**
   * Locks the entry's row, before any lock but its user's (#1221), only when
   * it belongs to the acting user (#1231), so a request for another user's
   * entry never makes its owner's writes wait, and stamps its `lastUpdated`
   * with the write's own stamp (#1592), under the actor's `update` conditions
   * (#1288): the start of every write the entry's owner alone makes, which is
   * an update of the entry, as the copy routes' and the rating change routes'
   * are. Another user's entry, or any entry for an actor that is no user,
   * answers `COLLECTION_ENTRY_NOT_FOUND` before anything is read or written,
   * as the reads of your own entry do. Answers what the write is checked
   * against, the entry's medium and its platform game or product, and the write's moment,
   * whose stamp every stamp the write sets itself carries.
   *
   * The `lastUpdated` write runs even for a write that turns out to change
   * nothing, such as a take-back repeated: ADR 0002 asks only that such a
   * repeat emits nothing and leaves the row it names as it was, and the
   * entry's stamp only makes the `updatedSince` catch-up resend the row.
   */
  async lockOwnEntryForUpdate(tx: Prisma.TransactionClient, entryId: string): Promise<EntryLock> {
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    const locked = actingUserId === null ? null : await this.lockEntry(tx, entryId, actingUserId);

    if (locked === null) {
      throw collectionEntryNotFound(entryId);
    }

    await writeEntryUnder(tx, this.abilityService, entryId, Action.update, {}, { lastUpdated: locked.stamp });

    return locked;
  }

  /**
   * Locks the entry's row and reads the write's moment, as {@link lockEntry}
   * does, once a plain read has found it inside the actor's `action`
   * conditions (#1231). An entry the actor may not write answers
   * `COLLECTION_ENTRY_NOT_FOUND` before anything is locked, so a request for
   * another user's entry never makes its owner's writes wait. The read takes
   * no lock, so {@link lockEntry}'s are still the transaction's first (#1221);
   * the write's own `where` still holds the entry to the conditions
   * ({@link writeEntryUnder}).
   */
  async lockEntryUnder(
    tx: Prisma.TransactionClient,
    abilityService: Pick<AbilityService, 'getCurrentResourceConditions'>,
    entryId: string,
    action: Action,
  ): Promise<EntryLock> {
    const writable = await tx.gameCollection.findFirst({
      where: {
        id: entryId,
        // eslint-disable-next-line no-restricted-syntax -- single-row pre-read for a write by id, not a collection read
        AND: abilityService.getCurrentResourceConditions(ResourceType.GameCollection, action),
      },
      select: { userId: true },
    });
    const locked = writable === null ? null : await this.lockEntry(tx, entryId, writable.userId);

    if (locked === null) {
      throw collectionEntryNotFound(entryId);
    }

    return locked;
  }

  /**
   * Brings the entry's removal into line with its copies (#1231), and
   * answers the entry's new state when it flipped, else null, with the soft
   * quotas an entry owned again went past:
   *
   * - **No owned copy, the entry live:** the entry is removed at `stamp`, the
   *   write's own, which no other write of the entry shares, as its stamps
   *   strictly increase under its lock (#1592). Its reason is `removeReason`
   *   when the write gives one, as an entry removal does, an explicit `null`
   *   included: the entry's removal is that request's. Otherwise it is the
   *   reason of the copy that removed it ({@link entryRemovalReason}). A copy
   *   taken back is no removal, so its reason never names the entry's.
   * - **An owned copy, the entry removed:** its removal clears, once it has
   *   taken a place in the quota of the entry's user (#1933). Every way back
   *   into a collection ends here: the game added again, a copy added, a copy
   *   restored, or a take-back undone.
   * - **No owned copy, the entry removed already:** it stays removed. A write
   *   that gives a `removeReason`, as a correction of the reason of a copy
   *   removed with the entry does, gives the entry that reason, whichever of
   *   the copies removed with it was corrected. Any other write keeps the
   *   entry's reason while a copy removed with the entry still carries it,
   *   and else reads it again from the copies ({@link entryRemovalReason}).
   *
   * It always sets `lastUpdated`, which bumps `updatedAt`, so the
   * `updatedSince` catch-up resends the row after any write of its copies
   * (`changedSince`).
   */
  async reconcileOwnership(
    tx: Prisma.TransactionClient,
    entryId: string,
    stamp: Date,
    removeReason?: GameRemovalReason | null,
  ): Promise<OwnershipReconcile> {
    const entry = await tx.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      select: {
        deleteReason: true,
        deletedAt: true,
        userId: true,
        _count: { select: { copies: { where: OWNED_COPY } } },
      },
    });
    const owned = entry._count.copies;

    if (owned === 0 && entry.deletedAt === null) {
      await this.writeEntry(tx, entryId, {
        deletedAt: stamp,
        deleteReason: removeReason === undefined ? await this.entryRemovalReason(tx, entryId, stamp) : removeReason,
        lastUpdated: stamp,
      });

      return { flipped: { id: entryId, deletedAt: stamp }, softOverages: [] };
    }

    if (owned > 0 && entry.deletedAt !== null) {
      const softOverages = await this.quotas.take('collection_entry_count', 1n, { userId: entry.userId }, tx);
      await this.writeEntry(tx, entryId, { deletedAt: null, deleteReason: null, lastUpdated: stamp });

      return { flipped: { id: entryId, deletedAt: null }, softOverages };
    }

    if (owned === 0 && entry.deletedAt !== null) {
      await this.writeEntry(tx, entryId, {
        deleteReason:
          removeReason === undefined
            ? await this.entryRemovalReason(tx, entryId, entry.deletedAt, entry.deleteReason)
            : removeReason,
        lastUpdated: stamp,
      });

      return { flipped: null, softOverages: [] };
    }

    await this.writeEntry(tx, entryId, { lastUpdated: stamp });

    return { flipped: null, softOverages: [] };
  }

  /**
   * The reason of the copy whose removal removed the entry at `deletedAt`, or
   * null when it gave none (#1231): the one definition both the flip and the
   * re-read use, so they agree.
   *
   * Every write that removes an entry stamps the copy's `removedAt` and the
   * entry's `deletedAt` with the same `stamp`, and so does the migration's
   * backfill. Each entry's stamps strictly increase under its lock, so no
   * other write's removal carries that instant, and that copy is the one
   * removed at `deletedAt` (#1592). When no copy was removed at that instant,
   * the copy removed last stands in.
   *
   * Several copies removed with the entry may carry different reasons once
   * one is corrected, so the entry's `current` reason, when given, stands
   * while one of them still carries it: an edit of another of them doesn't
   * take it back. Otherwise the copy created last among them names it.
   */
  private async entryRemovalReason(
    tx: Prisma.TransactionClient,
    entryId: string,
    deletedAt: Date,
    current?: GameRemovalReason | null,
  ): Promise<GameRemovalReason | null> {
    if (
      current !== undefined &&
      (await tx.collectionCopy.count({
        where: { entryId, removedAt: deletedAt, removeReason: current, AND: REMOVED_COPY },
      })) > 0
    ) {
      return current;
    }

    const select = { removeReason: true } as const;
    const latestFirst: Prisma.CollectionCopyOrderByWithRelationInput[] = [{ removedAt: 'desc' }, { createdAt: 'desc' }];
    const removedWithEntry = await tx.collectionCopy.findFirst({
      where: { entryId, removedAt: deletedAt, AND: REMOVED_COPY },
      orderBy: latestFirst,
      select,
    });
    const removing =
      removedWithEntry ??
      (await tx.collectionCopy.findFirst({ where: { entryId, AND: REMOVED_COPY }, orderBy: latestFirst, select }));

    return removing?.removeReason ?? null;
  }

  /**
   * The transaction every write runs in: `write`, the reconcile, the sync on
   * a flip, then `answer`. The emits wait for the commit, so no listener
   * hears of a change that rolled back, the warnings of soft quotas included
   * (#1933). The supply changes' emit is given `initiatedAt`, when the
   * request began: the audit measures a write from there, not from the write's
   * moment (#1592). The sync judges which lineups are still ahead by the
   * moment's clock, as a stamp ahead of it would keep a game on the lineup of
   * a date that hasn't started.
   */
  private async transact<W extends EntryWrite<unknown>, T>(
    write: (tx: Prisma.TransactionClient) => Promise<W>,
    answer: (tx: Prisma.TransactionClient, written: W) => Promise<T>,
    actingUserId: string | null,
    initiatedAt: Date,
    removeReason?: GameRemovalReason | null,
  ): Promise<T> {
    const { answered, softOverages, supplyChanges } = await this.db.$transaction(async (tx) => {
      const written = await write(tx);
      const { flipped, softOverages: returned } = await this.reconcileOwnership(
        tx,
        written.entryId,
        written.stamp,
        written.removeReason === undefined ? removeReason : written.removeReason,
      );
      const synced: CollectionSupplyChange[] | null =
        flipped === null ? null : await syncCollectionEntrySupply(tx, flipped, written.now);

      return {
        answered: await answer(tx, written),
        softOverages: [...(written.softOverages ?? []), ...returned],
        supplyChanges: synced,
      };
    });

    if (supplyChanges !== null) {
      emitCollectionSupplyChanges(this.eventEmitter, supplyChanges, actingUserId, initiatedAt);
    }

    this.quotas.emitSoftOverages(softOverages);

    return answered;
  }

  private async writeEntry(
    tx: Prisma.TransactionClient,
    entryId: string,
    data: Prisma.GameCollectionUncheckedUpdateInput,
  ): Promise<void> {
    await tx.gameCollection.update({ where: { id: entryId }, data, select: { id: true } });
  }
}
