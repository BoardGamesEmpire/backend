import type { GameCollection, Prisma } from '@bge/database';
import { Action, GameMedium, GameRemovalReason, lockUserKeyShare, QuotaScope, ResourceType } from '@bge/database';
import { uniqueViolation } from '@bge/database/testing';
import type { CollectionSupplyChange } from '@bge/event';
import { emitCollectionSupplyChanges, syncCollectionEntrySupply } from '@bge/event';
import { AbilityService } from '@bge/permissions';
import type { QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaService } from '@bge/quota';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb, rawQueryText, unwrapTransaction } from '@bge/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CollectionWriteService, retryKeyedAdd } from './collection-write.service';

// The user's lock has specs of its own, so `$queryRaw` here stands for the
// entry's lock alone.
jest.mock('@bge/database', () => ({ ...jest.requireActual('@bge/database'), lockUserKeyShare: jest.fn() }));

// The supply sync has its own spec in `@bge/event`; here it is a seam, so the
// tests below pin when a write runs it and what they pass (#1221).
jest.mock('@bge/event', () => ({
  syncCollectionEntrySupply: jest.fn(),
  emitCollectionSupplyChanges: jest.fn(),
}));

const syncSupply = jest.mocked(syncCollectionEntrySupply);
const emitSupply = jest.mocked(emitCollectionSupplyChanges);

const asTx = (mock: MockDatabaseService): Prisma.TransactionClient => mock as unknown as Prisma.TransactionClient;

const SUPPLY_CHANGES: CollectionSupplyChange[] = [
  { eventId: 'ev-1', changes: { paused: [], resumed: [], removedGames: [] } },
];

const NOW = new Date('2026-11-26T12:00:00Z');

/** When the requests below began, as their callers read it before any attempt (#1592). */
const STARTED_AT = new Date('2026-11-26T11:59:50Z');
const REMOVED_AT = new Date('2026-11-01T00:00:00Z');

/** The entry as reconcile reads it: its removal and reason, and its number of owned copies (#1231). */
const entryState = (deletedAt: Date | null, owned: number, deleteReason: GameRemovalReason | null = null) => ({
  deleteReason,
  deletedAt,
  userId: 'owner-1',
  _count: { copies: owned },
});

/** What the reconcile answers when the entry's ownership did not flip. */
const UNFLIPPED = { flipped: null, softOverages: [] };

/** The warning of an entry past a soft quota (#1933). */
const OVERAGE: QuotaSoftOverageEvent = {
  scope: QuotaScope.User,
  scopeId: 'owner-1',
  resource: 'collection_entry_count',
  currentUsage: '5',
  attemptedAmount: '1',
  limit: '5',
};

describe('CollectionWriteService', () => {
  let service: CollectionWriteService;
  let db: MockDatabaseService;
  let eventEmitter: { emit: jest.Mock };
  let quotas: jest.Mocked<Pick<QuotaService, 'emitSoftOverages' | 'take'>>;

  beforeEach(async () => {
    eventEmitter = { emit: jest.fn() };
    quotas = { emitSoftOverages: jest.fn(), take: jest.fn().mockResolvedValue([]) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        CollectionWriteService,
        // The entry-owner check of `lockOwnEntryForUpdate` reads it; the copy and
        // rating specs drive that, with the real runner (#1231).
        { provide: AbilityService, useValue: {} },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: QuotaService, useValue: quotas },
      ],
    });

    db = ctx.db;
    unwrapTransaction(db);
    syncSupply.mockResolvedValue([]);
    db.gameCollection.update.mockResolvedValue({ id: 'gc-1' } as GameCollection);
    db.collectionCopy.findFirst.mockResolvedValue(null);
    service = ctx.module.get(CollectionWriteService);
  });

  afterEach(() => jest.clearAllMocks());

  /** Records a callback transaction's start and commit in `order`, running it against the mock (#1221). */
  function recordTransaction(order: string[]): void {
    db.$transaction.mockImplementation((async (operations: unknown) => {
      order.push('begin');
      const result = await (operations as (tx: MockDatabaseService) => Promise<unknown>)(db);
      order.push('commit');

      return result;
    }) as never);
  }

  describe('reconcileOwnership (#1231)', () => {
    // The entry's removal is a summary of its copies: removed with its last
    // owned copy, with that copy's reason. A copy taken back is not a
    // removal, so its reason never names the entry's.
    it('removes a live entry that owns no copy, with the reason of the copy removed now, and answers it removed', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Traded } as never);

      await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).resolves.toEqual({
        flipped: { id: 'gc-1', deletedAt: NOW },
        softOverages: [],
      });

      expect(db.gameCollection.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'gc-1' },
        select: {
          deleteReason: true,
          deletedAt: true,
          userId: true,
          _count: { select: { copies: { where: { removedAt: null, retractedAt: null } } } },
        },
      });
      // The entry is removed at NOW, so the copy removed at NOW names its reason.
      expect(db.collectionCopy.findFirst).toHaveBeenCalledWith({
        where: { entryId: 'gc-1', removedAt: NOW, AND: { removedAt: { not: null }, retractedAt: null } },
        orderBy: [{ removedAt: 'desc' }, { createdAt: 'desc' }],
        select: { removeReason: true },
      });
      expect(db.gameCollection.update).toHaveBeenCalledWith({
        where: { id: 'gc-1' },
        data: { deletedAt: NOW, deleteReason: GameRemovalReason.Traded, lastUpdated: NOW },
        select: { id: true },
      });
    });

    it('removes it with no reason when no removed copy gave one', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deletedAt: NOW,
        deleteReason: null,
        lastUpdated: NOW,
      });
    });

    // An entry removal's own reason names the entry's removal, an explicit
    // null as much as a reason, so no copy is read for another (#1231).
    it.each([
      ['a reason', GameRemovalReason.Sold],
      ['null', null],
    ])('removes it with the reason the entry removal gave, %s, and reads no copy for one', async (_, reason) => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Traded } as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW, reason);

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deletedAt: NOW,
        deleteReason: reason,
        lastUpdated: NOW,
      });
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
    });

    it('clears the removal of an entry that owns a copy again, and answers it live', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);

      await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).resolves.toEqual({
        flipped: { id: 'gc-1', deletedAt: null },
        softOverages: [],
      });

      expect(db.gameCollection.update).toHaveBeenCalledWith({
        where: { id: 'gc-1' },
        data: { deletedAt: null, deleteReason: null, lastUpdated: NOW },
        select: { id: true },
      });
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
    });

    /**
     * #1933. An entry owned again counts again in its user's
     * `collection_entry_count` quota, whichever write brought it back, so the
     * place is taken here, where they all meet. No other outcome adds an entry.
     */
    describe('its place in the collection quota (#1933)', () => {
      it("takes a place for the entry's user before an entry owned again is written, and hands back its warnings", async () => {
        const order: string[] = [];
        db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);
        quotas.take.mockImplementation(async () => (order.push('take'), [OVERAGE]));
        db.gameCollection.update.mockImplementation((async () => (order.push('write'), { id: 'gc-1' })) as never);

        await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).resolves.toEqual({
          flipped: { id: 'gc-1', deletedAt: null },
          softOverages: [OVERAGE],
        });

        expect(quotas.take).toHaveBeenCalledWith('collection_entry_count', 1n, { userId: 'owner-1' }, db);
        expect(order).toEqual(['take', 'write']);
      });

      it('writes nothing when the quota refuses the entry its place', async () => {
        const refused = new Error('refused');
        db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);
        quotas.take.mockRejectedValue(refused);

        await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).rejects.toBe(refused);

        expect(db.gameCollection.update).not.toHaveBeenCalled();
      });

      it.each([
        ['a live entry that owns a copy', null, 2],
        ['an entry removed with its last copy', null, 0],
        ['an entry that stays removed', REMOVED_AT, 0],
      ])('takes nothing for %s', async (_, deletedAt, owned) => {
        db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(deletedAt, owned) as never);

        await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

        expect(quotas.take).not.toHaveBeenCalled();
      });
    });

    // Every write through the runner bumps the entry's `lastUpdated`, and so
    // its `updatedAt`, so the `updatedSince` catch-up resends the row when a
    // copy changes, though ownership did not flip.
    it('answers null for a live entry that owns a copy, and still bumps lastUpdated', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 2) as never);

      await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).resolves.toEqual(UNFLIPPED);

      expect(db.gameCollection.update).toHaveBeenCalledWith({
        where: { id: 'gc-1' },
        data: { lastUpdated: NOW },
        select: { id: true },
      });
    });

    // The entry's reason is a summary of its copies, so a corrected reason on
    // the copy that removed it reaches it, though the entry doesn't flip (#1231).
    it("reads a removed entry's reason again from the copy that removed it, and answers null", async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Stolen } as never);

      await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW)).resolves.toEqual(UNFLIPPED);

      expect(db.gameCollection.update).toHaveBeenCalledWith({
        where: { id: 'gc-1' },
        data: { deleteReason: GameRemovalReason.Stolen, lastUpdated: NOW },
        select: { id: true },
      });
    });

    // A correction of the reason of any copy removed with the entry gives
    // the entry that reason, not only one of the newest copy (#1231).
    it('gives a removed entry the reason the write gives, and reads no copy', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 0, GameRemovalReason.Sold) as never);

      await expect(service.reconcileOwnership(asTx(db), 'gc-1', NOW, GameRemovalReason.Gifted)).resolves.toEqual(
        UNFLIPPED,
      );

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deleteReason: GameRemovalReason.Gifted,
        lastUpdated: NOW,
      });
      expect(db.collectionCopy.count).not.toHaveBeenCalled();
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
    });

    // Copies A and B were removed with the entry as Sold, and A's reason was
    // corrected to Gifted, which the entry took. An edit of B that gives no
    // reason must not hand the entry B's Sold back (#1231).
    it("keeps a removed entry's reason while a copy removed with it still carries it", async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(
        entryState(REMOVED_AT, 0, GameRemovalReason.Gifted) as never,
      );
      db.collectionCopy.count.mockResolvedValue(1);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Sold } as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

      expect(db.collectionCopy.count).toHaveBeenCalledWith({
        where: {
          entryId: 'gc-1',
          removedAt: REMOVED_AT,
          removeReason: GameRemovalReason.Gifted,
          AND: { removedAt: { not: null }, retractedAt: null },
        },
      });
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deleteReason: GameRemovalReason.Gifted,
        lastUpdated: NOW,
      });
    });

    it('reads the reason again when no copy removed with the entry carries its reason any more', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(
        entryState(REMOVED_AT, 0, GameRemovalReason.Gifted) as never,
      );
      db.collectionCopy.count.mockResolvedValue(0);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Sold } as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deleteReason: GameRemovalReason.Sold,
        lastUpdated: NOW,
      });
    });
  });

  /**
   * #1231. The flip and the re-read take the entry's reason from one
   * definition: the copy removed at the entry's `deletedAt`, which every
   * removal stamps from the same instant. Each write carries one stamp and no
   * two share one, so a copy removed at any other instant was removed by
   * another write, and lends the entry its reason only when no copy removed
   * at `deletedAt` is left (#1592).
   */
  describe("the entry's removal reason among several removed copies (#1231)", () => {
    it("re-reads the reason of the copy removed at the entry's deletedAt, not the copy removed last", async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 0) as never);
      db.collectionCopy.findFirst.mockImplementation((async (args: { where: { removedAt?: unknown } }) =>
        // The copy removed at the entry's instant, or one stamped later,
        // which a "latest first" read alone would pick.
        args.where.removedAt === REMOVED_AT
          ? { removeReason: GameRemovalReason.Sold }
          : { removeReason: GameRemovalReason.Lost }) as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

      expect(db.collectionCopy.findFirst).toHaveBeenCalledTimes(1);
      expect(db.collectionCopy.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({ removedAt: REMOVED_AT });
      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deleteReason: GameRemovalReason.Sold,
        lastUpdated: NOW,
      });
    });

    // The copy removed with the entry was taken back since, so no copy
    // removed at its instant is left: the copy removed last stands in.
    it('falls back to the copy removed last when none was removed at deletedAt', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 0) as never);
      db.collectionCopy.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ removeReason: GameRemovalReason.Traded } as never);

      await service.reconcileOwnership(asTx(db), 'gc-1', NOW);

      expect(db.collectionCopy.findFirst).toHaveBeenNthCalledWith(2, {
        where: { entryId: 'gc-1', AND: { removedAt: { not: null }, retractedAt: null } },
        orderBy: [{ removedAt: 'desc' }, { createdAt: 'desc' }],
        select: { removeReason: true },
      });
      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toEqual({
        deleteReason: GameRemovalReason.Traded,
        lastUpdated: NOW,
      });
    });
  });

  describe('lockEntry (#1231)', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it("locks the owner's row, then the entry's FOR UPDATE by id and owner, and answers its owner, platform game, medium and removal, with the write's moment", async () => {
      jest.useFakeTimers().setSystemTime(NOW);
      const locked = {
        deletedAt: null,
        medium: GameMedium.Physical,
        platformGameId: 'pg-1',
        productId: null,
        userId: 'user-1',
      };
      const order: string[] = [];
      jest.mocked(lockUserKeyShare).mockImplementationOnce(async () => void order.push('user'));
      db.$queryRaw.mockImplementationOnce((async () => {
        order.push('entry');
        return [{ ...locked, lastUpdated: null }];
      }) as never);

      await expect(service.lockEntry(asTx(db), 'gc-1', 'user-1')).resolves.toEqual({
        entry: locked,
        now: NOW,
        stamp: NOW,
      });
      expect(lockUserKeyShare).toHaveBeenCalledWith(db, 'user-1');
      expect(order).toEqual(['user', 'entry']);

      const [query] = db.$queryRaw.mock.calls[0] as unknown as [Prisma.Sql];
      expect(rawQueryText(query)).toBe(
        'SELECT deleted_at AS "deletedAt", last_updated AS "lastUpdated", medium, platform_game_id AS "platformGameId", product_id AS "productId", user_id AS "userId" FROM game_collections WHERE id = ? AND user_id = ? FOR UPDATE',
      );
      expect(query.values).toEqual(['gc-1', 'user-1']);
    });

    // The moment is read once the lock is held, so a write that waited for
    // another holder is stamped after it (#1592).
    it('the moment is read after the lock (#1592)', async () => {
      jest.useFakeTimers().setSystemTime(NOW);
      const LATER = new Date('2026-11-26T12:00:05.000Z');
      db.$queryRaw.mockImplementation((async () => {
        jest.setSystemTime(LATER);
        return [
          {
            deletedAt: null,
            lastUpdated: null,
            medium: GameMedium.Physical,
            platformGameId: 'pg-1',
            productId: null,
            userId: 'u',
          },
        ];
      }) as never);

      const locked = await service.lockEntry(asTx(db), 'gc-1', 'user-1');

      expect(locked).toMatchObject({ now: LATER, stamp: LATER });
    });

    // The clock stepped back since the entry's last write, and this one is
    // still stamped after it, while the clock it read stays the clock (#1592).
    it("the stamp is later than the entry's stored lastUpdated, and the clock is not moved by it (#1592)", async () => {
      jest.useFakeTimers().setSystemTime(NOW);
      const ahead = new Date('2026-11-26T12:00:05.000Z');
      db.$queryRaw.mockResolvedValue([
        {
          deletedAt: null,
          lastUpdated: ahead,
          medium: GameMedium.Physical,
          platformGameId: 'pg-1',
          productId: null,
          userId: 'u',
        },
      ] as never);

      const locked = await service.lockEntry(asTx(db), 'gc-1', 'user-1');

      expect(locked).toMatchObject({ now: NOW, stamp: new Date('2026-11-26T12:00:05.001Z') });
    });

    it('answers null for an entry that does not exist', async () => {
      db.$queryRaw.mockResolvedValue([] as never);

      await expect(service.lockEntry(asTx(db), 'gc-404', 'user-1')).resolves.toBeNull();
    });

    // Given its owner, the lock names them, so another user's entry is never
    // locked (#1231).
    it("locks only the given owner's entry", async () => {
      db.$queryRaw.mockResolvedValue([] as never);

      await expect(service.lockEntry(asTx(db), 'gc-1', 'user-2')).resolves.toBeNull();

      const [query] = db.$queryRaw.mock.calls[0] as unknown as [Prisma.Sql];
      expect(rawQueryText(query)).toMatch(/WHERE id = \? AND user_id = \? FOR UPDATE$/);
      expect(query.values).toEqual(['gc-1', 'user-2']);
    });
  });

  describe('lockEntryUnder (#1231)', () => {
    const COND = { userId: 'user-1' };
    const abilityService = { getCurrentResourceConditions: jest.fn(() => [COND]) };
    const ENTRY = {
      deletedAt: null,
      medium: GameMedium.Physical,
      platformGameId: 'pg-1',
      productId: null,
      userId: 'user-1',
    };

    afterEach(() => {
      jest.useRealTimers();
    });

    it("reads the entry under the action's conditions, then locks it", async () => {
      jest.useFakeTimers().setSystemTime(NOW);
      db.gameCollection.findFirst.mockResolvedValue({ userId: 'user-1' } as never);
      db.$queryRaw.mockResolvedValue([{ ...ENTRY, lastUpdated: null }] as never);

      await expect(service.lockEntryUnder(asTx(db), abilityService, 'gc-1', Action.delete)).resolves.toEqual({
        entry: ENTRY,
        now: NOW,
        stamp: NOW,
      });

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.GameCollection,
        Action.delete,
      );
      expect(db.gameCollection.findFirst).toHaveBeenCalledWith({
        where: { id: 'gc-1', AND: [COND] },
        select: { userId: true },
      });
      expect(lockUserKeyShare).toHaveBeenCalledWith(db, 'user-1');
      expect(db.gameCollection.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
        db.$queryRaw.mock.invocationCallOrder[0] ?? 0,
      );
    });

    // A request for an entry the actor may not write locks nothing, so it
    // can't make the owner's writes wait behind it.
    it('answers COLLECTION_ENTRY_NOT_FOUND for an entry outside the conditions, and locks nothing', async () => {
      db.gameCollection.findFirst.mockResolvedValue(null);

      await expect(service.lockEntryUnder(asTx(db), abilityService, 'gc-1', Action.update)).rejects.toMatchObject({
        status: 404,
        code: 'COLLECTION_ENTRY_NOT_FOUND',
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('answers COLLECTION_ENTRY_NOT_FOUND for an entry gone before the lock', async () => {
      db.gameCollection.findFirst.mockResolvedValue({ userId: 'user-1' } as never);
      db.$queryRaw.mockResolvedValue([] as never);

      await expect(service.lockEntryUnder(asTx(db), abilityService, 'gc-1', Action.update)).rejects.toMatchObject({
        code: 'COLLECTION_ENTRY_NOT_FOUND',
      });
    });
  });

  describe('run (#1221, #1231)', () => {
    // The write, the reconcile and the sync share one transaction, so a
    // flip and the offers it pauses or resumes commit together. The emit
    // waits for the commit, so no listener hears of a change that rolled
    // back. The transaction keeps the default isolation, READ COMMITTED:
    // the sync relies on each of its statements reading what had committed
    // when it started.
    it('reconciles after the write and syncs a flip in the same transaction, then emits once it commits', async () => {
      const order: string[] = [];
      recordTransaction(order);
      db.gameCollection.findUniqueOrThrow.mockImplementation((async () => {
        order.push('reconcile');
        return entryState(null, 0);
      }) as never);
      syncSupply.mockImplementation(async () => {
        order.push('sync');
        return SUPPLY_CHANGES;
      });
      emitSupply.mockImplementation(() => {
        order.push('emit');
      });

      const result = await service.run(
        async () => {
          order.push('write');
          return { entryId: 'gc-1', now: NOW, stamp: NOW, result: 'the copy' };
        },
        'user-1',
        STARTED_AT,
      );

      expect(result).toBe('the copy');
      expect(order).toEqual(['begin', 'write', 'reconcile', 'sync', 'commit', 'emit']);
      expect(syncSupply).toHaveBeenCalledWith(db, { id: 'gc-1', deletedAt: NOW }, NOW);
      expect(emitSupply).toHaveBeenCalledWith(eventEmitter, SUPPLY_CHANGES, 'user-1', STARTED_AT);
      expect(db.$transaction.mock.calls[0]).toHaveLength(1);
    });

    it('runs no sync and emits nothing when ownership did not flip', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 1) as never);

      await service.run(async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, result: null }), 'user-1', STARTED_AT);

      expect(syncSupply).not.toHaveBeenCalled();
      expect(emitSupply).not.toHaveBeenCalled();
    });

    it('reconciles, syncs and emits nothing when the write fails', async () => {
      const refused = new Error('refused');

      await expect(service.run(async () => Promise.reject(refused), 'user-1', STARTED_AT)).rejects.toBe(refused);

      expect(db.gameCollection.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(syncSupply).not.toHaveBeenCalled();
      expect(emitSupply).not.toHaveBeenCalled();
    });

    // The write's own warnings, for a new entry, and the reconcile's, for one
    // owned again: both describe a place a rollback would give back (#1933).
    it('warns of the soft quotas the write and the reconcile went past, once it commits (#1933)', async () => {
      const order: string[] = [];
      recordTransaction(order);
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);
      const returned = { ...OVERAGE, currentUsage: '6' };
      quotas.take.mockResolvedValue([returned]);
      quotas.emitSoftOverages.mockImplementation(() => void order.push('warn'));

      await service.run(
        async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, result: null, softOverages: [OVERAGE] }),
        'user-1',
        STARTED_AT,
      );

      expect(order).toEqual(['begin', 'commit', 'warn']);
      expect(quotas.emitSoftOverages).toHaveBeenCalledWith([OVERAGE, returned]);
    });

    it('warns of nothing when the transaction fails after the write (#1933)', async () => {
      const failed = new Error('the sync failed');
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);
      quotas.take.mockResolvedValue([OVERAGE]);
      syncSupply.mockRejectedValue(failed);

      await expect(
        service.run(async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, result: null }), 'user-1', STARTED_AT),
      ).rejects.toBe(failed);

      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });

    it('emits the changes as nobody’s for an actor with no user (#1221)', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(REMOVED_AT, 1) as never);
      syncSupply.mockResolvedValue(SUPPLY_CHANGES);

      await service.run(async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, result: null }), null, STARTED_AT);

      expect(syncSupply).toHaveBeenCalledWith(db, { id: 'gc-1', deletedAt: null }, NOW);
      expect(emitSupply).toHaveBeenCalledWith(eventEmitter, SUPPLY_CHANGES, null, STARTED_AT);
    });
  });

  // The write reads its moment under the entry's lock. The reconcile stamps
  // the entry with its stamp; the sync judges which lineups are still ahead by
  // its clock, which the stamp may run ahead of. The emit gets neither: the
  // audit measures a write from its start, before any wait (#1592).
  describe("the write's moment, and the moment it started (#1592)", () => {
    const CALLED_AT = new Date('2026-11-26T12:00:00.000Z');
    const GRANTED_AT = new Date('2026-11-26T12:00:05.000Z');
    const STORED = new Date('2026-11-26T12:00:07.000Z');
    const STAMP = new Date('2026-11-26T12:00:07.001Z');

    /** A write that locks the entry: its moment is the lock's. */
    const lockingWrite = async (tx: Prisma.TransactionClient) => {
      const locked = await service.lockEntry(tx, 'gc-1', 'user-1');

      if (locked === null) {
        throw new Error('the entry was not locked');
      }

      return { entryId: 'gc-1', now: locked.now, stamp: locked.stamp };
    };

    beforeEach(() => {
      jest.useFakeTimers({ now: CALLED_AT, doNotFake: ['nextTick', 'setImmediate'] });
      db.$queryRaw.mockImplementation((async () => {
        jest.setSystemTime(GRANTED_AT);
        return [
          {
            deletedAt: null,
            lastUpdated: STORED,
            medium: GameMedium.Physical,
            platformGameId: 'pg-1',
            productId: null,
            userId: 'u',
          },
        ];
      }) as never);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      ['run', () => service.run(async (tx) => ({ ...(await lockingWrite(tx)), result: null }), 'user-1', STARTED_AT)],
      ['runForRow', () => service.runForRow(lockingWrite, async () => null, 'user-1', STARTED_AT)],
    ])(
      '%s hands its stamp to the reconcile, its clock to the sync and its start to the emit (#1592)',
      async (_, write) => {
        db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
        syncSupply.mockResolvedValue(SUPPLY_CHANGES);

        await write();

        expect(db.gameCollection.update.mock.calls.map(([{ data }]) => data)).toEqual([
          { deletedAt: STAMP, deleteReason: null, lastUpdated: STAMP },
        ]);
        expect(syncSupply).toHaveBeenCalledWith(db, { id: 'gc-1', deletedAt: STAMP }, GRANTED_AT);
        expect(emitSupply).toHaveBeenCalledWith(eventEmitter, SUPPLY_CHANGES, 'user-1', STARTED_AT);
      },
    );
  });

  describe('runForRow (#1231)', () => {
    // An entry route answers the row as the transaction leaves it: the
    // removal or acquisition its write caused is written by the reconcile,
    // after the write, so the row is read after that, in the same
    // transaction, still under the entry's lock.
    it('answers what `read` reads of the entry after the reconcile and the sync, in the same transaction', async () => {
      const order: string[] = [];
      recordTransaction(order);
      const row = { id: 'gc-1', deletedAt: NOW };
      db.gameCollection.findUniqueOrThrow.mockImplementation((async () => {
        order.push('reconcile');
        return entryState(null, 0);
      }) as never);
      syncSupply.mockImplementation(async () => {
        order.push('sync');
        return [];
      });
      const read = jest.fn(async () => {
        order.push('read');
        return row;
      });

      await expect(
        service.runForRow(
          async () => {
            order.push('write');
            return { entryId: 'gc-1', now: NOW, stamp: NOW };
          },
          read,
          'user-1',
          STARTED_AT,
        ),
      ).resolves.toBe(row);

      expect(order).toEqual(['begin', 'write', 'reconcile', 'sync', 'read', 'commit']);
      expect(read).toHaveBeenCalledWith(db, 'gc-1');
    });

    // A copy removal names its own reason, so none is read back from the
    // copies (#1231).
    it("run hands the reconcile the copy removal's reason (#1231)", async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Traded } as never);

      await service.run(
        async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, result: null }),
        'user-1',
        STARTED_AT,
        GameRemovalReason.Lost,
      );

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toMatchObject({
        deletedAt: NOW,
        deleteReason: GameRemovalReason.Lost,
      });
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
    });

    // A restore learns the reason it may remove the entry with only once it
    // has read the revision under the entry's lock, so the write names it in
    // its answer, and that wins over `run`'s (#1231).
    it('hands the reconcile the reason the write names under the lock (#1231)', async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Lost } as never);

      await service.run(
        async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW, removeReason: GameRemovalReason.Traded, result: null }),
        'user-1',
        STARTED_AT,
      );

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toMatchObject({
        deletedAt: NOW,
        deleteReason: GameRemovalReason.Traded,
      });
      expect(db.collectionCopy.findFirst).not.toHaveBeenCalled();
    });

    it("hands the reconcile the entry removal's reason (#1231)", async () => {
      db.gameCollection.findUniqueOrThrow.mockResolvedValue(entryState(null, 0) as never);
      db.collectionCopy.findFirst.mockResolvedValue({ removeReason: GameRemovalReason.Traded } as never);

      await service.runForRow(
        async () => ({ entryId: 'gc-1', now: NOW, stamp: NOW }),
        async () => null,
        'user-1',
        STARTED_AT,
        GameRemovalReason.Lost,
      );

      expect(db.gameCollection.update.mock.calls[0]?.[0]?.data).toMatchObject({
        deletedAt: NOW,
        deleteReason: GameRemovalReason.Lost,
      });
    });
  });
});

/**
 * #1231, #252. A keyed add that trips its key's unique runs once more, in a
 * transaction of its own, and finds the row the other request committed. An
 * add with no key, or a violation of another unique, is rethrown.
 */
describe('retryKeyedAdd', () => {
  const SPELLINGS = [['thing_entry_client_request_id_unique'], ['entryId', 'clientRequestId']] as const;

  it("runs a keyed add once more when it trips the key's unique, and answers the second run", async () => {
    const attempt = jest
      .fn()
      .mockRejectedValueOnce(uniqueViolation({ index: 'thing_entry_client_request_id_unique' }))
      .mockResolvedValueOnce('found');

    await expect(retryKeyedAdd(attempt, 'key-1', SPELLINGS)).resolves.toBe('found');
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('counts a violation whose constraint has no name, when the add was keyed', async () => {
    const attempt = jest
      .fn()
      .mockRejectedValueOnce(uniqueViolation({ omitDriverAdapterError: true }))
      .mockResolvedValueOnce('found');

    await expect(retryKeyedAdd(attempt, 'key-1', SPELLINGS)).resolves.toBe('found');
  });

  it.each([
    ['an add with no key', undefined, uniqueViolation({ index: 'thing_entry_client_request_id_unique' })],
    ['a violation of another unique', 'key-1', uniqueViolation({ index: 'thing_upstream_key_unique' })],
    ['an error that is no unique violation', 'key-1', new Error('boom')],
  ])('rethrows %s, and runs it once', async (_, key, error) => {
    const attempt = jest.fn().mockRejectedValue(error);

    await expect(retryKeyedAdd(attempt, key, SPELLINGS)).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
