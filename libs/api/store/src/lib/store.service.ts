import type { MutationEvent } from '@bge/actor-context';
import {
  constraintIdentity,
  createOrReplay,
  DatabaseService,
  identifiesConstraint,
  isPrismaUniqueConstraintError,
  normalizeClientRequestId,
  Prisma,
} from '@bge/database';
import { pickDefined } from '@bge/shared';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { normalizeStoreName } from './dto/create-store.dto';
import type { ListStoresQueryDto } from './dto/list-stores.query.dto';
import type { StoreDto } from './dto/store.dto';
import { nothingToUpdate, storeNameTaken, storeNotFound } from './store.errors';
import type { StoreEvents, StoreSnapshot } from './store.events';
import { StoreCreatedEvent, StoreRestoredEvent, StoreRetiredEvent, StoreUpdatedEvent } from './store.events';

/**
 * What a reader sees of a store: no `key`, which stays inside the server, and
 * not who added it (#933). The client request id is shown, so a client whose
 * add lost its answer can find the store it made (ADR 0002).
 */
export const STORE_SELECT = {
  clientRequestId: true,
  id: true,
  name: true,
  retiredAt: true,
  siteUrl: true,
} as const satisfies Prisma.StoreSelect;

// `accent` sensitivity ignores case only: "Café" and "Cafe" are different
// names to the unique index, so they stay different here.
const BY_NAME = new Intl.Collator('en', { sensitivity: 'accent' });

/**
 * The unique index that keeps store names apart ignoring case, in the one
 * spelling a P2002 identity reports it (see `identifiesConstraint`). It is an
 * index on lower(name), which the migration writes by hand and Prisma can't
 * model, so it has no columns or Prisma fields to report: its name is the
 * only spelling (#933).
 */
const NAME_INDEX_SPELLINGS = [['stores_name_lower_key']] as const;

/** A store a server admin adds (#933). */
export interface CreateStoreInput {
  /** Retries of one add share it, so a retry answers the store the add made (ADR 0002). */
  clientRequestId?: string;

  name: string;
  siteUrl?: string | null;
}

/** A server admin's edit to a store (#933). `undefined` leaves a field as it is. */
export interface UpdateStoreInput {
  name?: string;
  siteUrl?: string | null;
}

/** An event class for a change that keeps a store: its name, and how to build one. */
interface StoreChangeEventClass {
  readonly eventName: StoreEvents;
  new (before: StoreSnapshot, after: StoreSnapshot, initiatedAt: Date): MutationEvent<StoreSnapshot>;
}

/** A change to one store, read and written in one transaction. */
interface StoreChange {
  /** The store after the change, or null when it was already as asked and nothing was written. */
  after: StoreSnapshot | null;

  /** The store as it was before the change, read under its row lock. */
  before: StoreSnapshot;
}

@Injectable()
export class StoreService {
  private readonly logger = new Logger(StoreService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * The stores, A to Z by name ignoring case, and by id between two names
   * that compare equal, so the list reads the same every time (#933). The sort
   * runs here, not in the query: Prisma can't order by `lower(name)`, and the
   * list is a handful of rows server admins curate, so it isn't paged.
   *
   * Retired stores are left out unless `includeRetired` asks for them.
   */
  async list({ includeRetired }: ListStoresQueryDto): Promise<StoreDto[]> {
    const stores = await this.db.store.findMany({
      where: includeRetired ? {} : { retiredAt: null },
      select: STORE_SELECT,
    });

    return stores.sort((a, b) => BY_NAME.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * Adds a store for `userId`, the server admin adding it (#933). Its name
   * must differ from every other store's ignoring case, or it is refused with
   * 409 `STORE_NAME_TAKEN`. The store has no fixed key: only a seeded store
   * has one. The created event is announced after the insert, which is a
   * transaction of its own.
   *
   * Keyed by `clientRequestId` through `createOrReplay` (ADR 0002): an add
   * repeated under a key this server admin already used answers the store it
   * made, as that store now stands, renamed or retired since, and announces
   * nothing, so the add is audited once. Without a key, a repeat is refused
   * with `STORE_NAME_TAKEN`.
   */
  async create(
    userId: string,
    { name: sentName, siteUrl = null, clientRequestId: sentKey }: CreateStoreInput,
  ): Promise<StoreDto> {
    const initiatedAt = new Date();
    const name = normalizeStoreName(sentName);
    const clientRequestId = normalizeClientRequestId(sentKey);
    const find = (key: string) =>
      this.db.store.findUnique({
        where: { createdById_clientRequestId: { createdById: userId, clientRequestId: key } },
        select: STORE_SELECT,
      });

    const { row, replayed } = await createOrReplay<StoreSnapshot>({
      clientRequestId,
      find,
      label: 'store add',
      logger: this.logger,
      create: async () => {
        try {
          return await this.db.store.create({
            data: { name, siteUrl, clientRequestId, createdBy: { connect: { id: userId } } },
            select: STORE_SELECT,
          });
        } catch (error) {
          // A duplicate of this keyed add, committed first, holds the name too,
          // and Postgres may report either index. Left a unique violation, it
          // sends `createOrReplay` to that store; only a clash with no store
          // under the key is a name taken (#933).
          if (clientRequestId !== undefined && isPrismaUniqueConstraintError(error) && (await find(clientRequestId))) {
            throw error;
          }

          throw nameClashOr(error, name);
        }
      },
    });

    if (!replayed) {
      this.eventEmitter.emit(StoreCreatedEvent.eventName, new StoreCreatedEvent(row, initiatedAt));
    }

    return row;
  }

  /**
   * Renames a store, or changes or clears its site address (#933). An edit
   * must name at least one field (400 `NOTHING_TO_UPDATE`). A new name must
   * differ from every other store's ignoring case (409 `STORE_NAME_TAKEN`); a
   * store may take its own name in other capitals. An unknown id answers 404
   * `STORE_NOT_FOUND`.
   *
   * An edit whose every field already has the value sent changes nothing: it
   * writes nothing, announces nothing, and answers the store as it stands, as
   * a retried write does (ADR 0002). An audit row would otherwise record a
   * change that didn't happen.
   */
  async update(id: string, patch: UpdateStoreInput): Promise<StoreDto> {
    const changes = pickDefined({
      ...patch,
      name: patch.name === undefined ? undefined : normalizeStoreName(patch.name),
    });
    if (Object.keys(changes).length === 0) {
      throw nothingToUpdate();
    }

    const initiatedAt = new Date();

    let change: StoreChange;
    try {
      change = await this.change(id, (stored) =>
        (changes.name === undefined || changes.name === stored.name) &&
        (changes.siteUrl === undefined || changes.siteUrl === stored.siteUrl)
          ? null
          : changes,
      );
    } catch (error) {
      throw changes.name === undefined ? error : nameClashOr(error, changes.name);
    }

    return this.announce(change, StoreUpdatedEvent, initiatedAt);
  }

  /**
   * Retires a store, so it can no longer be newly chosen for a copy; the
   * copies that name it keep it (#933). A store is retired, never deleted.
   * Retiring a retired store answers it as it stands, keeping the time it was
   * first retired, and announces nothing, so a retry is safe (ADR 0002). An
   * unknown id answers 404 `STORE_NOT_FOUND`.
   */
  async retire(id: string): Promise<StoreDto> {
    const initiatedAt = new Date();
    const change = await this.change(id, (stored) => (stored.retiredAt === null ? { retiredAt: initiatedAt } : null));

    return this.announce(change, StoreRetiredEvent, initiatedAt);
  }

  /**
   * Brings a retired store back, so it can be chosen for a copy again (#933).
   * Bringing back a store that isn't retired answers it as it stands and
   * announces nothing, so a retry is safe (ADR 0002). An unknown id answers
   * 404 `STORE_NOT_FOUND`.
   */
  async restore(id: string): Promise<StoreDto> {
    const initiatedAt = new Date();
    const change = await this.change(id, (stored) => (stored.retiredAt === null ? null : { retiredAt: null }));

    return this.announce(change, StoreRestoredEvent, initiatedAt);
  }

  /**
   * Reads a store under its row lock and writes what `dataFor` asks of it, in
   * one transaction. `dataFor` answers null when the store is already as
   * asked, and nothing is written.
   *
   * The lock makes two server admins' writes to one store take turns. Without
   * it, under READ COMMITTED, two retirements at once would both read the
   * store as active and both announce a retirement, and the later event would
   * name as `before` a state it never replaced. `FOR NO KEY UPDATE` conflicts
   * with itself and not with the `FOR KEY SHARE` an insert that references the
   * store takes through its foreign key. Raw SQL because Prisma exposes no
   * row-locking clause; the row is read after it, through Prisma, so a store
   * that doesn't exist is the read's null.
   */
  private async change(
    id: string,
    dataFor: (stored: StoreSnapshot) => Prisma.StoreUpdateInput | null,
  ): Promise<StoreChange> {
    // A path id is unvalidated text, and Postgres refuses a NUL character in
    // text: with one, the lock below would fail as a database error, not a 404.
    // No store's id holds one, so it is a store that never was (#933).
    if (id.includes('\u0000')) {
      throw storeNotFound(id);
    }

    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM stores WHERE id = ${id} FOR NO KEY UPDATE`);

      const before = await tx.store.findUnique({ where: { id }, select: STORE_SELECT });
      if (before === null) {
        throw storeNotFound(id);
      }

      const data = dataFor(before);
      if (data === null) {
        return { before, after: null };
      }

      return { before, after: await tx.store.update({ where: { id }, data, select: STORE_SELECT }) };
    });
  }

  /**
   * Announces a committed change as an `eventClass` event, and answers the
   * store as it now stands. A change that wrote nothing announces nothing.
   */
  private announce({ before, after }: StoreChange, eventClass: StoreChangeEventClass, initiatedAt: Date): StoreDto {
    if (after === null) {
      return before;
    }

    this.eventEmitter.emit(eventClass.eventName, new eventClass(before, after, initiatedAt));

    return after;
  }
}

/**
 * A write's failure, as a server admin should hear it (#933). A unique
 * violation of the name's index is `STORE_NAME_TAKEN`, and so is one whose
 * constraint can't be named: the name's is the only unique a server admin
 * write can break, since none sets a key, the id is generated, and an add
 * whose client request id is taken has replayed before it gets here. The index is
 * known by its name, never by a target that lists `name`, which an expression
 * index doesn't report. Anything else is answered as it is.
 */
function nameClashOr(error: unknown, name: string): unknown {
  const identity = constraintIdentity(error);

  return identity.source === 'unknown' || identifiesConstraint(identity, ...NAME_INDEX_SPELLINGS)
    ? storeNameTaken(name)
    : error;
}
