import { ResourceType } from '@bge/database';
import { uniqueViolation } from '@bge/database/testing';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, createTestingModuleWithDb, rawQueryText } from '@bge/testing';
import { HttpStatus } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import type { StoreSnapshot } from './store.events';
import {
  StoreCreatedEvent,
  StoreEvents,
  StoreRestoredEvent,
  StoreRetiredEvent,
  StoreUpdatedEvent,
} from './store.events';
import { StoreService } from './store.service';

const NOW = new Date('2026-12-05T12:00:00.000Z');

/** The server admin adding a store. */
const ADMIN = 'admin-1';

/** What every store read and write selects: never the key, nor who added it (#933). */
const SELECT = { clientRequestId: true, id: true, name: true, retiredAt: true, siteUrl: true };

/** "Café" with its "é" written as "e" and a combining accent, as some keyboards send it. */
const CAFE_DECOMPOSED = 'Cafe\u0301';
const CAFE_COMPOSED = 'Caf\u00e9';

// The mock database ignores `select` and answers whole rows, so a row has every column.
const row = (id: string, name: string, retiredAt: Date | null = null) => ({
  clientRequestId: null,
  createdAt: NOW,
  createdById: null,
  id,
  key: null,
  name,
  retiredAt,
  siteUrl: `https://${id}.example/`,
  updatedAt: NOW,
});

describe('StoreService', () => {
  let service: StoreService;
  let db: MockDatabaseService;
  let emitter: { emit: jest.Mock };

  beforeEach(async () => {
    emitter = { emit: jest.fn() };
    const testing = await createTestingModuleWithDb({
      providers: [StoreService, { provide: EventEmitter2, useValue: emitter }],
    });

    db = testing.db;
    service = testing.module.get(StoreService);
    db.store.findMany.mockResolvedValue([]);
  });

  describe('list', () => {
    const whereOf = () => db.store.findMany.mock.calls[0][0]?.where;

    it('leaves retired stores out unless includeRetired (#933)', async () => {
      await service.list(new ListStoresQueryDto());
      expect(whereOf()).toEqual({ retiredAt: null });

      db.store.findMany.mockClear();
      await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'false' }));
      expect(whereOf()).toEqual({ retiredAt: null });

      db.store.findMany.mockClear();
      await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'true' }));
      expect(whereOf()).toEqual({});
    });

    it('never reads the internal key or who added a store, so neither can reach the wire (#933)', async () => {
      await service.list(new ListStoresQueryDto());

      expect(db.store.findMany.mock.calls[0][0]?.select).toEqual(SELECT);
    });

    it('orders by name ignoring case, then by id (#933)', async () => {
      db.store.findMany.mockResolvedValue([
        row('b', 'itch.io'),
        row('d', 'steam'),
        row('a', 'GOG'),
        row('c', 'Epic Games Store'),
        row('f', 'Same'),
        row('e', 'same'),
      ]);

      const stores = await service.list(new ListStoresQueryDto());

      expect(stores.map(({ id }) => id)).toEqual(['c', 'a', 'b', 'e', 'f', 'd']);
    });

    it('answers a retired store with the time it was retired (#933)', async () => {
      db.store.findMany.mockResolvedValue([row('a', 'Old Store', NOW)]);

      const stores = await service.list(plainToInstance(ListStoresQueryDto, { includeRetired: 'true' }));

      expect(stores).toEqual([expect.objectContaining({ id: 'a', name: 'Old Store', retiredAt: NOW })]);
    });
  });

  describe('server admin writes', () => {
    /** A store as a write reads and returns it: the events' snapshot. */
    const snapshot = (overrides: Partial<StoreSnapshot> = {}): StoreSnapshot => ({
      clientRequestId: null,
      id: 'store-1',
      name: 'Humble Store',
      retiredAt: null,
      siteUrl: 'https://www.humblebundle.com/store',
      ...overrides,
    });

    /** The lock every change to a store takes first, on the store's row. */
    const STORE_LOCK = 'SELECT id FROM stores WHERE id = ? FOR NO KEY UPDATE';

    /** A refusal with a store `code` and catalog `key`, as the exception carries them. */
    const refusal = (status: HttpStatus, code: string, key: string, args?: Record<string, unknown>) => ({
      status,
      response: expect.objectContaining({
        code,
        message: expect.objectContaining({ key, ...(args && { args }) }),
      }),
    });

    let steps: string[];

    /**
     * The client a transaction's callback receives: a mock of its own, so a
     * spec can tell a write inside the transaction from one on the root client,
     * which would escape the row lock and the commit (#933).
     */
    let tx: MockDatabaseService;

    /** The stored row, and the row an update leaves, as the mock database answers them. */
    function givenStored(stored: StoreSnapshot | null): void {
      tx.store.findUnique.mockResolvedValue(stored as never);
      tx.store.update.mockImplementation((async ({ data }: { data: Partial<StoreSnapshot> }) => {
        steps.push('update');

        return { ...stored, ...data };
      }) as never);
    }

    /** The single event emitted, by name and payload. */
    const emitted = () => {
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [name, event] = emitter.emit.mock.calls[0];

      return { name, event };
    };

    beforeEach(() => {
      steps = [];
      tx = createMockDatabaseService();
      // Runs the callback against the transaction's own mock and logs the
      // commit, so a spec can place the emit after it.
      db.$transaction.mockImplementation((async (operations: unknown) => {
        const result = await (operations as (client: MockDatabaseService) => Promise<unknown>)(tx);
        steps.push('commit');

        return result;
      }) as never);
      tx.$queryRaw.mockImplementation((async () => {
        steps.push('lock');

        return [{ id: 'store-1' }];
      }) as never);
      emitter.emit.mockImplementation(() => steps.push('emit'));
    });

    // A lock or write on the root client would run outside the transaction:
    // the lock would end before the write, and two server admins' writes
    // would no longer take turns (#933).
    it('locks, reads and writes a store on the transaction, never on the root client (#933)', async () => {
      const writes: Array<[string, () => Promise<unknown>]> = [
        ['update', () => service.update('store-1', { name: 'Humble' })],
        ['retire', () => service.retire('store-1')],
        ['restore', () => service.restore('store-1')],
      ];

      for (const [label, write] of writes) {
        givenStored(snapshot({ retiredAt: label === 'restore' ? NOW : null }));
        tx.$queryRaw.mockClear();
        tx.store.update.mockClear();

        await write();

        expect([label, rawQueryText(tx.$queryRaw.mock.calls[0]?.[0])]).toEqual([label, STORE_LOCK]);
        expect([label, tx.store.update.mock.calls.length]).toEqual([label, 1]);
      }

      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.store.findUnique).not.toHaveBeenCalled();
      expect(db.store.update).not.toHaveBeenCalled();
    });

    describe('create', () => {
      it('adds a store and announces it once, as a create (#933)', async () => {
        const created = snapshot();
        db.store.create.mockResolvedValue(created as never);

        await expect(
          service.create(ADMIN, { name: 'Humble Store', siteUrl: 'https://www.humblebundle.com/store' }),
        ).resolves.toEqual(created);

        expect(db.store.create).toHaveBeenCalledWith({
          data: {
            clientRequestId: undefined,
            createdBy: { connect: { id: ADMIN } },
            name: 'Humble Store',
            siteUrl: 'https://www.humblebundle.com/store',
          },
          select: SELECT,
        });
        // Without a key there is nothing to look up (ADR 0002).
        expect(db.store.findUnique).not.toHaveBeenCalled();

        const { name, event } = emitted();
        expect(name).toBe(StoreEvents.Created);
        expect(event).toBeInstanceOf(StoreCreatedEvent);
        expect(event).toMatchObject({
          action: 'create',
          after: created,
          before: null,
          subject: ResourceType.Store,
          subjectId: 'store-1',
        });
      });

      it('stores no site address when none is sent (#933)', async () => {
        db.store.create.mockResolvedValue(snapshot({ siteUrl: null }) as never);

        await service.create(ADMIN, { name: 'Humble Store' });

        expect(db.store.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ name: 'Humble Store', siteUrl: null }) }),
        );
      });

      // The name's unique is an index on lower(name), so `"steam"` clashes
      // with the seeded `Steam`. Prisma can't model the index, so the
      // violation is known by its name, never by a target naming `name`.
      it('answers STORE_NAME_TAKEN, and announces nothing, for a violation of the lower(name) index (#933)', async () => {
        db.store.create.mockRejectedValue(uniqueViolation({ index: 'stores_name_lower_key' }));

        await expect(service.create(ADMIN, { name: 'steam' })).rejects.toMatchObject(
          refusal(HttpStatus.CONFLICT, 'STORE_NAME_TAKEN', 'errors.store.name_taken', { name: 'steam' }),
        );
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // The name's is the only unique an unkeyed server admin write can break:
      // the key is never written by one, and the id is generated (#933).
      it('answers STORE_NAME_TAKEN for a unique violation that names no constraint (#933)', async () => {
        db.store.create.mockRejectedValue(uniqueViolation({ omitMeta: true }));

        await expect(service.create(ADMIN, { name: 'steam' })).rejects.toMatchObject(
          refusal(HttpStatus.CONFLICT, 'STORE_NAME_TAKEN', 'errors.store.name_taken', { name: 'steam' }),
        );
      });

      it('rethrows a violation of another constraint, or one reported only as a target of name (#933)', async () => {
        for (const violation of [
          uniqueViolation({ index: 'stores_key_key' }),
          uniqueViolation({ target: ['name'], omitDriverAdapterError: true }),
        ]) {
          db.store.create.mockRejectedValueOnce(violation);

          await expect(service.create(ADMIN, { name: 'steam' })).rejects.toBe(violation);
        }

        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // The two spellings look and read the same, and the unique index
      // compares bytes, so one form is stored (#933).
      it('stores the name in composed form, so one written with a combining accent is the same name (#933)', async () => {
        db.store.create.mockResolvedValue(snapshot({ name: CAFE_COMPOSED }) as never);

        await service.create(ADMIN, { name: ` ${CAFE_DECOMPOSED} ` });

        expect(db.store.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ name: CAFE_COMPOSED }) }),
        );
      });

      describe('with a client request id (ADR 0002)', () => {
        const byKey = (clientRequestId: string) => ({
          where: { createdById_clientRequestId: { createdById: ADMIN, clientRequestId } },
          select: SELECT,
        });

        it('adds the store under the key and announces it, when the key is new (#933)', async () => {
          const created = snapshot({ clientRequestId: 'req-1' });
          db.store.findUnique.mockResolvedValue(null);
          db.store.create.mockResolvedValue(created as never);

          await expect(service.create(ADMIN, { name: 'Humble Store', clientRequestId: ' req-1 ' })).resolves.toEqual(
            created,
          );

          expect(db.store.findUnique).toHaveBeenCalledWith(byKey('req-1'));
          expect(db.store.create).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({ clientRequestId: 'req-1', createdBy: { connect: { id: ADMIN } } }),
            }),
          );
          expect(emitter.emit).toHaveBeenCalledTimes(1);
        });

        // The first add's answer was lost: the retry answers that store as it
        // now stands, whatever the retry sends, and the add is audited once.
        it('answers the store a repeat made, renamed since, and adds and announces nothing (#933)', async () => {
          const made = snapshot({ clientRequestId: 'req-1', name: 'Humble' });
          db.store.findUnique.mockResolvedValue(made as never);

          await expect(service.create(ADMIN, { name: 'Humble Store', clientRequestId: 'req-1' })).resolves.toEqual(
            made,
          );

          expect(db.store.findUnique).toHaveBeenCalledWith(byKey('req-1'));
          expect(db.store.create).not.toHaveBeenCalled();
          expect(emitter.emit).not.toHaveBeenCalled();
        });

        // Both attempts missed the lookup. The second insert waited on the
        // first's and may report the name's index rather than the key's: a
        // store under the key makes it a replay, not STORE_NAME_TAKEN.
        it('answers a concurrent duplicate’s store when the insert reports the name’s index (#933)', async () => {
          const winner = snapshot({ clientRequestId: 'req-1' });
          db.store.findUnique.mockResolvedValueOnce(null).mockResolvedValue(winner as never);
          db.store.create.mockRejectedValue(uniqueViolation({ index: 'stores_name_lower_key' }));

          await expect(service.create(ADMIN, { name: 'Humble Store', clientRequestId: 'req-1' })).resolves.toEqual(
            winner,
          );
          expect(emitter.emit).not.toHaveBeenCalled();
        });

        it('answers STORE_NAME_TAKEN when another store holds the name and none is under the key (#933)', async () => {
          db.store.findUnique.mockResolvedValue(null);
          db.store.create.mockRejectedValue(uniqueViolation({ index: 'stores_name_lower_key' }));

          await expect(service.create(ADMIN, { name: 'steam', clientRequestId: 'req-1' })).rejects.toMatchObject(
            refusal(HttpStatus.CONFLICT, 'STORE_NAME_TAKEN', 'errors.store.name_taken', { name: 'steam' }),
          );
          expect(emitter.emit).not.toHaveBeenCalled();
        });

        // A blank key is no key: stored, it would make every later blank-keyed
        // add by this server admin replay the first.
        it('adds without a key when the key is blank (#933)', async () => {
          db.store.create.mockResolvedValue(snapshot() as never);

          await service.create(ADMIN, { name: 'Humble Store', clientRequestId: '   ' });

          expect(db.store.findUnique).not.toHaveBeenCalled();
          expect(db.store.create).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ clientRequestId: undefined }) }),
          );
        });
      });
    });

    describe('update', () => {
      // Coded, so a client can tell it from a field that failed validation (#933).
      it('refuses an edit that names no field with NOTHING_TO_UPDATE, before reading anything (#933)', async () => {
        for (const patch of [{}, { name: undefined, siteUrl: undefined }]) {
          await expect(service.update('store-1', patch)).rejects.toMatchObject(
            refusal(HttpStatus.BAD_REQUEST, 'NOTHING_TO_UPDATE', 'common.at_least_one_field'),
          );
        }

        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('answers STORE_NOT_FOUND for an id that never was a store (#933)', async () => {
        givenStored(null);

        await expect(service.update('missing', { name: 'Renamed' })).rejects.toMatchObject(
          refusal(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'errors.store.not_found', { id: 'missing' }),
        );
        expect(tx.store.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('locks the store, renames it, and announces the change after commit with both states (#933)', async () => {
        const before = snapshot();
        givenStored(before);

        const after = await service.update('store-1', { name: 'Humble' });

        expect(after).toEqual({ ...before, name: 'Humble' });
        expect(rawQueryText(tx.$queryRaw.mock.calls[0][0])).toBe(STORE_LOCK);
        expect((tx.$queryRaw.mock.calls[0][0] as { values: unknown[] }).values).toEqual(['store-1']);
        expect(tx.store.update).toHaveBeenCalledWith({
          where: { id: 'store-1' },
          data: { name: 'Humble' },
          select: SELECT,
        });
        expect(steps).toEqual(['lock', 'update', 'commit', 'emit']);
        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(db.store.findUnique).not.toHaveBeenCalled();
        expect(db.store.update).not.toHaveBeenCalled();

        const { name, event } = emitted();
        expect(name).toBe(StoreEvents.Updated);
        expect(event).toBeInstanceOf(StoreUpdatedEvent);
        expect(event).toMatchObject({
          action: 'update',
          before,
          after,
          subject: ResourceType.Store,
          subjectId: 'store-1',
        });
      });

      it('clears the site address with null (#933)', async () => {
        givenStored(snapshot());

        await expect(service.update('store-1', { siteUrl: null })).resolves.toMatchObject({ siteUrl: null });
        expect(tx.store.update).toHaveBeenCalledWith(expect.objectContaining({ data: { siteUrl: null } }));
      });

      // As a retried write is (ADR 0002): the store is already as asked, so
      // the answer is the store as it stands, and no audit row claims a change
      // that didn't happen (#933).
      it('writes and announces nothing when every field sent already has that value (#933)', async () => {
        const stored = snapshot();
        givenStored(stored);

        await expect(service.update('store-1', { name: stored.name, siteUrl: stored.siteUrl })).resolves.toEqual(
          stored,
        );
        expect(tx.store.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('renames in composed form, so a name written with a combining accent is the same name (#933)', async () => {
        givenStored(snapshot({ name: CAFE_COMPOSED }));

        await service.update('store-1', { name: CAFE_DECOMPOSED });

        // Already the stored name once composed: nothing to write (#933).
        expect(tx.store.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // Only the case differs, which is still a new name for readers (#933).
      it('renames a store to its own name in other capitals (#933)', async () => {
        givenStored(snapshot({ name: 'Steam' }));

        await expect(service.update('store-1', { name: 'STEAM' })).resolves.toMatchObject({ name: 'STEAM' });
        expect(emitter.emit).toHaveBeenCalledTimes(1);
      });

      it('answers STORE_NAME_TAKEN, and announces nothing, for a rename onto another store’s name (#933)', async () => {
        givenStored(snapshot({ name: 'GOG' }));
        tx.store.update.mockRejectedValue(uniqueViolation({ index: 'stores_name_lower_key' }));

        await expect(service.update('store-1', { name: 'STEAM' })).rejects.toMatchObject(
          refusal(HttpStatus.CONFLICT, 'STORE_NAME_TAKEN', 'errors.store.name_taken', { name: 'STEAM' }),
        );
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    describe('retire', () => {
      it('stamps the time it was retired and announces it after commit (#933)', async () => {
        const before = snapshot();
        givenStored(before);
        const start = Date.now();

        const after = await service.retire('store-1');

        expect(after.retiredAt).toBeInstanceOf(Date);
        expect(after.retiredAt?.getTime()).toBeGreaterThanOrEqual(start);
        expect(after.retiredAt?.getTime()).toBeLessThanOrEqual(Date.now());
        expect(tx.store.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'store-1' }, data: { retiredAt: after.retiredAt } }),
        );
        expect(steps).toEqual(['lock', 'update', 'commit', 'emit']);

        const { name, event } = emitted();
        expect(name).toBe(StoreEvents.Retired);
        expect(event).toBeInstanceOf(StoreRetiredEvent);
        expect(event).toMatchObject({
          action: 'update',
          before,
          after,
          subject: ResourceType.Store,
          subjectId: 'store-1',
        });
      });

      // A retry is safe: it answers the store as it stands and keeps the
      // first retirement's time (ADR 0002, #933).
      it('answers a retired store as it stands, writing and announcing nothing (#933)', async () => {
        const stored = snapshot({ retiredAt: NOW });
        givenStored(stored);

        await expect(service.retire('store-1')).resolves.toEqual(stored);
        expect(tx.store.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it.each([
        ['update', () => service.update('a\u0000b', { name: 'Renamed' })],
        ['retire', () => service.retire('a\u0000b')],
        ['restore', () => service.restore('a\u0000b')],
      ])(
        'answers STORE_NOT_FOUND for an id with a NUL character, never asking the database (%s, #933)',
        async (_, call) => {
          await expect(call()).rejects.toMatchObject(
            refusal(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'errors.store.not_found', { id: 'a\u0000b' }),
          );
          expect(db.$transaction).not.toHaveBeenCalled();
        },
      );

      it('answers STORE_NOT_FOUND for an id that never was a store (#933)', async () => {
        givenStored(null);

        await expect(service.retire('missing')).rejects.toMatchObject(
          refusal(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'errors.store.not_found', { id: 'missing' }),
        );
      });
    });

    describe('restore', () => {
      it('brings a retired store back and announces it after commit (#933)', async () => {
        const before = snapshot({ retiredAt: NOW });
        givenStored(before);

        await expect(service.restore('store-1')).resolves.toEqual({ ...before, retiredAt: null });
        expect(tx.store.update).toHaveBeenCalledWith(expect.objectContaining({ data: { retiredAt: null } }));
        expect(steps).toEqual(['lock', 'update', 'commit', 'emit']);

        const { name, event } = emitted();
        expect(name).toBe(StoreEvents.Restored);
        expect(event).toBeInstanceOf(StoreRestoredEvent);
        expect(event).toMatchObject({
          action: 'update',
          before,
          after: { ...before, retiredAt: null },
          subject: ResourceType.Store,
          subjectId: 'store-1',
        });
      });

      it('answers a store that was never retired as it stands, writing and announcing nothing (#933)', async () => {
        const stored = snapshot();
        givenStored(stored);

        await expect(service.restore('store-1')).resolves.toEqual(stored);
        expect(tx.store.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('answers STORE_NOT_FOUND for an id that never was a store (#933)', async () => {
        givenStored(null);

        await expect(service.restore('missing')).rejects.toMatchObject(
          refusal(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'errors.store.not_found', { id: 'missing' }),
        );
      });
    });
  });
});
