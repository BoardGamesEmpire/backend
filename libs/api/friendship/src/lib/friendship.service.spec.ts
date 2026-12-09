import type { Friendship } from '@bge/database';
import { Action, FriendshipStatus, Prisma, ResourceType } from '@bge/database';
import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import { t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockDatabaseService } from '@bge/testing';
import { batchTransactionCall, createTestingModuleWithDb, paginationQuery } from '@bge/testing';
import { BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ExtendedNetworkProducer } from './extended-network/extended-network.producer';
import {
  FriendRequestedEvent,
  FriendshipEvents,
  FriendshipRemovedEvent,
  FriendshipRespondedEvent,
} from './friendship.events';
import { FriendshipService } from './friendship.service';

/**
 * A P2002 with no `meta`, which is what `@prisma/client@7.8.0` +
 * `@prisma/adapter-pg` raises (#298). Fabricated through `@bge/database`'s shared
 * factory rather than locally so there is one definition of the shape, pinned
 * against a real database by `apps/api-e2e/src/database/p2002-shape.spec.ts`.
 */
const uniqueViolation = uniqueViolationWithoutMeta;

/** The P2025 Prisma raises when a write's `where` matches no row. */
const notFound = () =>
  new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
    code: 'P2025',
    clientVersion: 'test',
  });

const acceptingUser = { id: 'user-2', preferences: { allowFriendRequests: true } };

const COND = { id: 'sentinel-condition' };
const ME = 'user-1';
const OTHER = 'user-2';

const friendship = (overrides: Partial<Friendship> = {}): Friendship =>
  ({
    id: 'f-1',
    requesterId: ME,
    addresseeId: OTHER,
    status: FriendshipStatus.Pending,
    message: null,
    respondedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as Friendship;

describe('FriendshipService', () => {
  let service: FriendshipService;
  let db: MockDatabaseService;
  let abilityService: jest.Mocked<Pick<AbilityService, 'getCurrentResourceConditions' | 'getActingUserId'>>;
  let compose: jest.SpyInstance;
  let extendedNetwork: jest.Mocked<Pick<ExtendedNetworkProducer, 'changed'>>;
  // The service's log lines by level: a refusal the route is specified to
  // give logs nothing at error level, and a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;
  let eventEmitter: jest.Mocked<Pick<EventEmitter2, 'emit'>>;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = {
      getCurrentResourceConditions: jest.fn().mockReturnValue([COND]),
      getActingUserId: jest.fn().mockReturnValue(ME),
    };
    extendedNetwork = { changed: jest.fn().mockResolvedValue(undefined) };
    eventEmitter = { emit: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        FriendshipService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the lists actually run.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: ExtendedNetworkProducer, useValue: extendedNetwork },
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(FriendshipService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
  });

  afterEach(() => {
    jest.clearAllMocks();
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  describe('create', () => {
    it('rejects a self-request', async () => {
      await expect(service.create({ addresseeId: ME })).rejects.toThrow(BadRequestException);
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });

    it('rejects when the addressee does not exist', async () => {
      db.user.findUnique.mockResolvedValue(null);
      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(NotFoundException);
    });

    it('rejects when the addressee is not accepting requests', async () => {
      db.user.findUnique.mockResolvedValue({ id: OTHER, preferences: { allowFriendRequests: false } } as never);
      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(ForbiddenException);
    });

    it('rejects a reverse-direction duplicate that is already accepted', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }),
      );
      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(BadRequestException);
      expect(db.friendship.update).not.toHaveBeenCalled();
      expect(db.friendship.create).not.toHaveBeenCalled();
    });

    it('is forbidden to request when a block exists', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Blocked }));
      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(ForbiddenException);
      expect(db.friendship.update).not.toHaveBeenCalled();
      expect(db.friendship.create).not.toHaveBeenCalled();
    });

    it('reactivates a declined row and clears its stale message', async () => {
      const respondedAt = new Date('2026-12-01T00:00:00Z');
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(
        friendship({
          requesterId: OTHER,
          addresseeId: ME,
          status: FriendshipStatus.Declined,
          message: 'old note',
          respondedAt,
        }),
      );
      db.friendship.update.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      // An omitted message resets to null (not left unchanged). The where pins
      // the row as read (see the guard tests below).
      const call = db.friendship.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'f-1', status: FriendshipStatus.Declined, requesterId: OTHER, respondedAt });
      expect(call.data).toEqual(
        expect.objectContaining({
          requesterId: ME,
          addresseeId: OTHER,
          status: FriendshipStatus.Pending,
          message: null,
          respondedAt: null,
        }),
      );
      expect(db.friendship.create).not.toHaveBeenCalled();
    });

    // A request is no friendship step, so the extended network table has nothing to
    // rebuild (#497). A request writes `Pending` over no row or a declined or
    // withdrawn one, never over an accepted one.
    it('queues no extended network table rebuild for a request (#497)', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(null);
      db.friendship.create.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      expect(db.friendship.create).toHaveBeenCalled();
      expect(extendedNetwork.changed).not.toHaveBeenCalled();
    });

    it('creates a pending request when none exists', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(null);
      db.friendship.create.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      const call = db.friendship.create.mock.calls[0][0];
      expect(call.data).toEqual(
        expect.objectContaining({ requesterId: ME, addresseeId: OTHER, pairKey: [ME, OTHER].sort().join(':') }),
      );
      expect(db.friendship.update).not.toHaveBeenCalled();
    });

    // A concurrent request between the same two users wins the unique
    // pairKey; the row is read again and refused as it now stands.
    it('reads the row again when a concurrent request wins the pair, and refuses it as pending', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.create.mockRejectedValue(uniqueViolation());

      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(BadRequestException);
      expect(db.friendship.create).toHaveBeenCalledTimes(1);
    });

    it('maps a write that misses on every attempt to a 409 Conflict', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(null);
      db.friendship.create.mockRejectedValue(uniqueViolation());

      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(ConflictException);
      expect(db.friendship.create).toHaveBeenCalledTimes(3);
    });

    // Regression: the pre-check runs on a snapshot that can go stale, so the
    // repurposing update lands only on the row as read. A row a concurrent
    // request, answer or block moved misses (P2025) and is read again: it is
    // refused as it now stands rather than silently flipped back to Pending.
    it('reads a repurposable row again when another write moved it, and refuses it as it now stands', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique
        .mockResolvedValueOnce(friendship({ status: FriendshipStatus.Declined }))
        .mockResolvedValueOnce(friendship({ status: FriendshipStatus.Blocked }));
      db.friendship.update.mockRejectedValue(notFound());

      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(ForbiddenException);
      expect(db.friendship.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('respond', () => {
    it('lets the addressee accept a pending request', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));

      await service.respond('f-1', FriendshipStatus.Accepted);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Friendship, Action.update);
      expect(db.friendship.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'f-1', AND: [COND] }) }),
      );
    });

    it('forbids the requester from accepting their own request', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: ME, addresseeId: OTHER }));
      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(ForbiddenException);
    });

    it('rejects accepting a non-pending request', async () => {
      db.friendship.findUnique.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }),
      );
      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(BadRequestException);
    });

    it('forbids the addressee from withdrawing', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      await expect(service.respond('f-1', FriendshipStatus.Withdrawn)).rejects.toThrow(ForbiddenException);
    });

    it('reorients the row so the blocker becomes the requester', async () => {
      db.friendship.findUnique.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }),
      );
      db.friendship.update.mockResolvedValue(friendship({ status: FriendshipStatus.Blocked }));

      await service.respond('f-1', FriendshipStatus.Blocked);

      expect(db.friendship.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: FriendshipStatus.Blocked,
            requester: { connect: { id: ME } },
            addressee: { connect: { id: OTHER } },
          }),
        }),
      );
    });

    it('throws NotFound when the friendship is not visible', async () => {
      db.friendship.findUnique.mockResolvedValue(null);
      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(NotFoundException);
    });

    // A response read the row as Pending, but a concurrent one may have moved
    // it since. Writing only while it is still Pending means a withdrawal
    // can't undo an accept it lost the race to, and it lets a decline or a
    // withdrawal skip the extended network table's rebuild (#497).
    it.each([
      ['an accept', FriendshipStatus.Accepted, friendship({ requesterId: OTHER, addresseeId: ME })],
      ['a decline', FriendshipStatus.Declined, friendship({ requesterId: OTHER, addresseeId: ME })],
      ['a withdrawal', FriendshipStatus.Withdrawn, friendship({ requesterId: ME, addresseeId: OTHER })],
    ] as const)('writes %s only while the row is still Pending (#497)', async (_case, status, row) => {
      db.friendship.findUnique.mockResolvedValue(row);
      db.friendship.update.mockResolvedValue(friendship({ status }));

      await service.respond('f-1', status);

      expect(db.friendship.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'f-1', status: FriendshipStatus.Pending, AND: [COND] }),
        }),
      );
    });

    it('refuses a response a concurrent one overtook as no longer pending (#497)', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: ME, addresseeId: OTHER }));
      db.friendship.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.respond('f-1', FriendshipStatus.Withdrawn)).rejects.toThrow(BadRequestException);
      expect(extendedNetwork.changed).not.toHaveBeenCalled();
      // A lost race is the route's answer, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });

    // A block can end a friendship from any status, but its event's `before`
    // must be the row it wrote over: the listener clears the notification of
    // a Pending request it ends (#1649). A request asked again between the
    // read and the write misses the pinned write, and the block lands on the
    // row as read again.
    it('writes a block on the row as read, reading it again when it moved (#1649)', async () => {
      db.friendship.findUnique
        .mockResolvedValueOnce(friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Declined }))
        .mockResolvedValueOnce(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update
        .mockRejectedValueOnce(notFound())
        .mockResolvedValueOnce(friendship({ requesterId: ME, addresseeId: OTHER, status: FriendshipStatus.Blocked }));

      await service.respond('f-1', FriendshipStatus.Blocked);

      expect(db.friendship.update).toHaveBeenCalledTimes(2);
      expect(db.friendship.update.mock.calls[0][0].where).toMatchObject({
        requesterId: OTHER,
        status: FriendshipStatus.Declined,
      });
      expect(db.friendship.update.mock.calls[1][0].where).toMatchObject({
        requesterId: OTHER,
        status: FriendshipStatus.Pending,
      });
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit.mock.calls[0][1]).toMatchObject({
        before: { requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Pending },
      });
    });

    // A declined request asked again and declined again is Declined by the
    // same requester again: only the answer time tells it from the row read.
    // Pinned, a block written over the second answer reads it first, so its
    // event's `before` is the row it wrote over (#1649).
    it('writes a block on the answer as read, reading it again when it was answered again (#1649)', async () => {
      const firstAnswer = new Date('2026-12-01T10:00:00.000Z');
      const secondAnswer = new Date('2026-12-02T10:00:00.000Z');
      db.friendship.findUnique
        .mockResolvedValueOnce(
          friendship({
            requesterId: OTHER,
            addresseeId: ME,
            status: FriendshipStatus.Declined,
            respondedAt: firstAnswer,
          }),
        )
        .mockResolvedValueOnce(
          friendship({
            requesterId: OTHER,
            addresseeId: ME,
            status: FriendshipStatus.Declined,
            respondedAt: secondAnswer,
          }),
        );
      db.friendship.update
        .mockRejectedValueOnce(notFound())
        .mockResolvedValueOnce(friendship({ requesterId: ME, addresseeId: OTHER, status: FriendshipStatus.Blocked }));

      await service.respond('f-1', FriendshipStatus.Blocked);

      expect(db.friendship.update.mock.calls[0][0].where).toMatchObject({ respondedAt: firstAnswer });
      expect(db.friendship.update.mock.calls[1][0].where).toMatchObject({ respondedAt: secondAnswer });
      expect(eventEmitter.emit.mock.calls[0][1]).toMatchObject({ before: { respondedAt: secondAnswer } });
    });

    // A request withdrawn and asked again the other way round is Pending
    // again, so the status alone can't tell it from the one read. Pinning
    // the requester refuses an accept of what is now the actor's own request.
    it('refuses an accept once the request was asked again the other way round (#1649)', async () => {
      db.friendship.findUnique
        .mockResolvedValueOnce(friendship({ requesterId: OTHER, addresseeId: ME }))
        .mockResolvedValueOnce(friendship({ requesterId: ME, addresseeId: OTHER }));
      db.friendship.update.mockRejectedValueOnce(notFound());

      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(ForbiddenException);
      expect(db.friendship.update).toHaveBeenCalledTimes(1);
      expect(db.friendship.update.mock.calls[0][0].where).toMatchObject({
        requesterId: OTHER,
        status: FriendshipStatus.Pending,
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    // The read and the write repeat only while other writes keep moving the
    // row: a write that keeps missing gives up.
    it('gives up after three writes that miss (#1649)', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockRejectedValue(notFound());

      await expect(service.respond('f-1', FriendshipStatus.Blocked)).rejects.toThrow(ForbiddenException);
      expect(db.friendship.update).toHaveBeenCalledTimes(3);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    // The extended network table counts accepted friendships only (#497). An accept
    // adds one, and a block can end one, so both queue a rebuild of both
    // users' neighbourhoods once written.
    it.each([
      ['an accept', FriendshipStatus.Accepted, friendship({ requesterId: OTHER, addresseeId: ME })],
      [
        'a block',
        FriendshipStatus.Blocked,
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }),
      ],
      ['a block of a request', FriendshipStatus.Blocked, friendship({ requesterId: OTHER, addresseeId: ME })],
    ] as const)(
      "queues both users' extended network table rebuilds once %s is written (#497)",
      async (_case, status, row) => {
        // The database mocks and this one count calls on separate counters, so
        // the order is logged rather than read from `invocationCallOrder`.
        const order: string[] = [];
        db.friendship.findUnique.mockResolvedValue(row);
        db.friendship.update.mockImplementation((async () => {
          order.push('update');
          return friendship({ requesterId: OTHER, addresseeId: ME, status });
        }) as never);
        extendedNetwork.changed.mockImplementation(async () => {
          order.push('queue');
        });

        await service.respond('f-1', status);

        expect(extendedNetwork.changed).toHaveBeenCalledTimes(1);
        expect([...extendedNetwork.changed.mock.calls[0][0]].sort()).toEqual([ME, OTHER].sort());
        expect(order).toEqual(['update', 'queue']);
      },
    );

    // The guarded write proves the row was Pending, which no step counts, and
    // a decline or a withdrawal leaves it unaccepted.
    it.each([
      ['a decline', FriendshipStatus.Declined, friendship({ requesterId: OTHER, addresseeId: ME })],
      ['a withdrawal', FriendshipStatus.Withdrawn, friendship({ requesterId: ME, addresseeId: OTHER })],
    ] as const)('queues no extended network table rebuild for %s (#497)', async (_case, status, row) => {
      db.friendship.findUnique.mockResolvedValue(row);
      db.friendship.update.mockResolvedValue(friendship({ status }));

      await service.respond('f-1', status);

      expect(extendedNetwork.changed).not.toHaveBeenCalled();
    });

    // While the queue's Redis is unreachable, queueing neither settles nor
    // rejects. The friendship is already written, so the request answers.
    it('answers without waiting for the rebuild to be queued (#497)', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));
      extendedNetwork.changed.mockReturnValue(new Promise<void>(() => undefined));

      await expect(service.respond('f-1', FriendshipStatus.Accepted)).resolves.toEqual(
        expect.objectContaining({ status: FriendshipStatus.Accepted }),
      );
      expect(extendedNetwork.changed).toHaveBeenCalledTimes(1);
    });

    it('queues no extended network table rebuild for a response that is refused, or that matches no row it may change (#497)', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: ME, addresseeId: OTHER }));
      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(ForbiddenException);

      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      await expect(service.respond('f-1', FriendshipStatus.Blocked)).rejects.toThrow(
        new ForbiddenException(t('errors.friendship.forbidden_modify')),
      );

      expect(extendedNetwork.changed).not.toHaveBeenCalled();
      // The scoped write matching no row is a refusal, logged at debug (#238).
      expect(debugLog).toHaveBeenCalledWith('Mutating friendship with id f-1: the scoped write matched no row');
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('forbids the blocked party from deleting the block', async () => {
      // Blocker is OTHER (requester of the blocked row); acting user is ME.
      db.friendship.findUnique.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Blocked }),
      );
      await expect(service.remove('f-1')).rejects.toThrow(ForbiddenException);
      expect(db.friendship.delete).not.toHaveBeenCalled();
    });

    // The blocked-party check reads the row before the delete. A block
    // written in between misses the pinned delete, and the row read again
    // is refused like any block (#1649).
    it('refuses a removal once the other user blocked in between (#1649)', async () => {
      db.friendship.findUnique
        .mockResolvedValueOnce(friendship({ requesterId: ME, addresseeId: OTHER, status: FriendshipStatus.Accepted }))
        .mockResolvedValueOnce(friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Blocked }));
      db.friendship.delete.mockRejectedValueOnce(notFound());

      await expect(service.remove('f-1')).rejects.toThrow(ForbiddenException);
      expect(db.friendship.delete).toHaveBeenCalledTimes(1);
      expect(db.friendship.delete.mock.calls[0][0].where).toMatchObject({
        requesterId: ME,
        status: FriendshipStatus.Accepted,
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('lets a participant unfriend', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));
      db.friendship.delete.mockResolvedValue(friendship());

      await service.remove('f-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Friendship, Action.delete);
      expect(db.friendship.delete).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'f-1', AND: [COND] }) }),
      );
    });

    // An unfriend removes a friendship step, and the extended network table loses it
    // only when this rebuild runs (#497).
    it("queues both users' extended network table rebuilds once a removal is written (#497)", async () => {
      const order: string[] = [];
      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));
      db.friendship.delete.mockImplementation((async () => {
        order.push('delete');
        return friendship({ status: FriendshipStatus.Accepted });
      }) as never);
      extendedNetwork.changed.mockImplementation(async () => {
        order.push('queue');
      });

      await service.remove('f-1');

      expect(extendedNetwork.changed).toHaveBeenCalledTimes(1);
      expect([...extendedNetwork.changed.mock.calls[0][0]].sort()).toEqual([ME, OTHER].sort());
      expect(order).toEqual(['delete', 'queue']);
    });

    // The status is the deleted row's own, so no concurrent change can make
    // it stale. An unblock or a removed request ends no accepted friendship.
    it.each([
      ['an unblock', FriendshipStatus.Blocked],
      ['a removed request', FriendshipStatus.Pending],
      ['a removed declined request', FriendshipStatus.Declined],
    ] as const)('queues no extended network table rebuild for %s (#497)', async (_case, status) => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: ME, addresseeId: OTHER, status }));
      db.friendship.delete.mockResolvedValue(friendship({ requesterId: ME, addresseeId: OTHER, status }));

      await service.remove('f-1');

      expect(extendedNetwork.changed).not.toHaveBeenCalled();
    });

    it('queues no extended network table rebuild for a removal that is refused (#497)', async () => {
      db.friendship.findUnique.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Blocked }),
      );
      await expect(service.remove('f-1')).rejects.toThrow(ForbiddenException);

      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));
      db.friendship.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for a delete.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      await expect(service.remove('f-1')).rejects.toThrow(
        new ForbiddenException(t('errors.friendship.forbidden_modify')),
      );

      expect(extendedNetwork.changed).not.toHaveBeenCalled();
      // The scoped delete matching no row is a refusal, logged at debug (#238).
      expect(debugLog).toHaveBeenCalledWith('Mutating friendship with id f-1: the scoped write matched no row');
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  // The write's conditions refuse an actor with no abilities, or one whose
  // condition can't be built, with 403 inside the try: the route's answer,
  // rethrown as it came and not logged as a failure (#238).
  it.each([
    { name: 'respond', run: () => service.respond('f-1', FriendshipStatus.Blocked) },
    { name: 'remove', run: () => service.remove('f-1') },
  ])("$name rethrows a 403 from the write's conditions without an error log (#238)", async ({ run }) => {
    const refusal = new ForbiddenException(t('common.forbidden.access'));
    db.friendship.findUnique.mockResolvedValue(
      friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }),
    );
    abilityService.getCurrentResourceConditions.mockImplementation(((_type: ResourceType, action: Action) => {
      if (action !== Action.read) {
        throw refusal;
      }

      return [COND];
    }) as never);

    await expect(run()).rejects.toBe(refusal);
    expect(errorLog).not.toHaveBeenCalled();
  });

  // A refusal is mapped before the error log, so only a failure reaches it:
  // logged with its message and stack, and rethrown as it came (#238, #1426).
  it.each([
    {
      name: 'respond',
      fail: (failure: Error) => {
        db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
        db.friendship.update.mockRejectedValue(failure);
      },
      run: () => service.respond('f-1', FriendshipStatus.Blocked),
    },
    {
      name: 'remove',
      fail: (failure: Error) => {
        db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }));
        db.friendship.delete.mockRejectedValue(failure);
      },
      run: () => service.remove('f-1'),
    },
  ])(
    '$name still logs an unexpected failure with its message and stack, and rethrows it unchanged',
    async ({ fail, run }) => {
      const failure = new Error('db down');
      fail(failure);

      await expect(run()).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith('Error mutating friendship with id f-1: db down', failure.stack);
    },
  );

  /**
   * #1649. Each write emits one audited event once it succeeds, for the
   * notification listener to tell the addressee of a request and the
   * requester of its acceptance. A snapshot keeps the five columns the events
   * need, and never the request's message.
   */
  describe('domain events (#1649)', () => {
    const SNAPSHOT_KEYS = ['addresseeId', 'id', 'requesterId', 'respondedAt', 'status'];

    /** The one event emitted, by name. */
    const emitted = () => {
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);

      return eventEmitter.emit.mock.calls[0];
    };

    it('create emits FriendshipEvents.Requested with a null before for a first request', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(null);
      db.friendship.create.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      const [name, event] = emitted();
      expect(name).toBe(FriendshipEvents.Requested);
      expect(event).toBeInstanceOf(FriendRequestedEvent);
      expect(event).toMatchObject({
        before: null,
        after: { id: 'f-1', requesterId: ME, addresseeId: OTHER, status: FriendshipStatus.Pending },
      });
    });

    // The listener tells a request from a later one on the same row by the
    // row's write time, so the event carries the time this request wrote.
    it("create's event carries the row's updatedAt as written", async () => {
      const written = new Date('2026-12-07T12:00:00.005Z');
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Withdrawn }));
      db.friendship.update.mockResolvedValue(friendship({ updatedAt: written }) as never);

      await service.create({ addresseeId: OTHER });

      const [, event] = emitted();
      expect((event as FriendRequestedEvent).writtenAt).toBe(written);
      // Beside the snapshot, not in it: the audit record stays free of timestamps.
      expect((event as FriendRequestedEvent).after).not.toHaveProperty('updatedAt');
    });

    it('create emits Requested with the declined row as before when it repurposes one', async () => {
      const declined = friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Declined });
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(declined);
      db.friendship.update.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      const [name, event] = emitted();
      expect(name).toBe(FriendshipEvents.Requested);
      expect(event).toMatchObject({
        before: { id: 'f-1', requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Declined },
        after: { id: 'f-1', requesterId: ME, addresseeId: OTHER, status: FriendshipStatus.Pending },
      });
    });

    // The declined row read before the write can be deleted before it runs;
    // the update misses, and the next read finds no row, so a new one is
    // created. A `before` naming the deleted row would record a new request
    // as an update of another.
    it('create emits Requested with a null before when the row it read was deleted before the write', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique
        .mockResolvedValueOnce(friendship({ id: 'f-gone', status: FriendshipStatus.Declined }))
        .mockResolvedValueOnce(null);
      db.friendship.update.mockRejectedValue(notFound());
      db.friendship.create.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      const [, event] = emitted();
      expect(event).toMatchObject({ before: null, after: { id: 'f-1' } });
    });

    // Read as absent, then created and declined by the other user before the
    // write: the create misses on the pair, and the next read repurposes the
    // declined row, so `before` is that row rather than null (#1649).
    it('create emits Requested with the row it wrote over when one appeared after the first read', async () => {
      const declined = friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Declined });
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(declined);
      db.friendship.create.mockRejectedValue(uniqueViolation());
      db.friendship.update.mockResolvedValue(friendship() as never);

      await service.create({ addresseeId: OTHER });

      const [, event] = emitted();
      expect(event).toMatchObject({
        before: { id: 'f-1', requesterId: OTHER, status: FriendshipStatus.Declined },
        after: { id: 'f-1', requesterId: ME, status: FriendshipStatus.Pending },
      });
    });

    it('create emits nothing for a request it refuses', async () => {
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValue(null);
      db.friendship.create.mockRejectedValue(uniqueViolation());

      await expect(service.create({ addresseeId: OTHER })).rejects.toThrow(ConflictException);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('respond emits FriendshipEvents.Responded with the read row as before and the written row as after', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockResolvedValue(
        friendship({ requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted }) as never,
      );

      await service.respond('f-1', FriendshipStatus.Accepted);

      const [name, event] = emitted();
      expect(name).toBe(FriendshipEvents.Responded);
      expect(event).toBeInstanceOf(FriendshipRespondedEvent);
      expect(event).toMatchObject({
        before: { requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Pending },
        after: { requesterId: OTHER, addresseeId: ME, status: FriendshipStatus.Accepted },
      });
    });

    // One clock reading stamps the answer and the event, so the audit row's
    // start and the row's respondedAt agree.
    it('respond stamps the answer with the time the event starts from', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted }) as never);

      await service.respond('f-1', FriendshipStatus.Accepted);

      const [, event] = emitted();
      expect(db.friendship.update.mock.calls[0][0].data).toMatchObject({
        respondedAt: (event as FriendshipRespondedEvent).initiatedAt,
      });
    });

    it('respond emits nothing when the guarded write refuses a request no longer pending', async () => {
      db.friendship.findUnique.mockResolvedValue(friendship({ requesterId: OTHER, addresseeId: ME }));
      db.friendship.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.respond('f-1', FriendshipStatus.Accepted)).rejects.toThrow(BadRequestException);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('remove emits FriendshipEvents.Removed with the deleted row as before', async () => {
      const read = new Date('2026-12-07T10:00:00.000Z');
      const deleted = new Date('2026-12-07T11:00:00.000Z');
      db.friendship.findUnique.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted, respondedAt: read }));
      // The delete pins the status and the requester, not the answer time,
      // so the row it deleted can differ from the one read only there.
      db.friendship.delete.mockResolvedValue(friendship({ status: FriendshipStatus.Accepted, respondedAt: deleted }));

      await service.remove('f-1');

      const [name, event] = emitted();
      expect(name).toBe(FriendshipEvents.Removed);
      expect(event).toBeInstanceOf(FriendshipRemovedEvent);
      // The deleted row itself, not the one read before the delete.
      expect(event).toMatchObject({
        before: { id: 'f-1', status: FriendshipStatus.Accepted, respondedAt: deleted },
        after: null,
      });
    });

    it('no emitted snapshot carries the request message', async () => {
      const withMessage = { message: 'hi' };
      db.user.findUnique.mockResolvedValue(acceptingUser as never);
      db.friendship.findUnique.mockResolvedValueOnce(
        friendship({ status: FriendshipStatus.Withdrawn, ...withMessage }),
      );
      db.friendship.update.mockResolvedValueOnce(friendship(withMessage) as never);
      await service.create({ addresseeId: OTHER, message: 'hi' });

      db.friendship.findUnique.mockResolvedValueOnce(
        friendship({ requesterId: OTHER, addresseeId: ME, ...withMessage }),
      );
      db.friendship.update.mockResolvedValue(
        friendship({ status: FriendshipStatus.Accepted, ...withMessage }) as never,
      );
      await service.respond('f-1', FriendshipStatus.Accepted);

      db.friendship.findUnique.mockResolvedValueOnce(friendship(withMessage));
      db.friendship.delete.mockResolvedValue(friendship(withMessage));
      await service.remove('f-1');

      const snapshots = eventEmitter.emit.mock.calls.flatMap(([, event]) => {
        const { before, after } = event as FriendshipRespondedEvent;

        return [before, after].filter((side) => side !== null);
      });
      expect(snapshots).toHaveLength(5);
      for (const side of snapshots) {
        expect(Object.keys(side).sort()).toEqual(SNAPSHOT_KEYS);
      }
    });
  });

  /**
   * #515. Both reads declare their own set, the acting user's friendships, and
   * the ceiling only clips it. Staff and the Owner read every friendship on the
   * server through their wildcard rules, so before this the wide list showed
   * them everyone's. `Friendship`'s envelope is guarded, so a read
   * that stops composing answers 500 at the envelope rather than widening
   * again. That is why the composer call itself is pinned.
   */
  describe('reads', () => {
    const MINE = { OR: [{ requesterId: ME }, { addresseeId: ME }] };

    beforeEach(() => {
      db.friendship.findMany.mockResolvedValue([]);
      db.friendship.count.mockResolvedValue(0);
    });

    it("listForUser asks the composer for its where clause, declaring the acting user's friendships", async () => {
      await service.listForUser(paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.Friendship, Action.read, MINE);
    });

    // The status filter is a query parameter, not scope, so it sits beside the
    // composed clause rather than inside it.
    it('listForUser queries with the composed clause and the status filter beside it', async () => {
      await service.listForUser(Object.assign(paginationQuery({ limit: 10 }), { status: FriendshipStatus.Accepted }));

      expect(db.friendship.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [{ ...MINE, AND: [COND] }, { status: FriendshipStatus.Accepted }] },
        }),
      );
    });

    it('listForUser applies no status filter when none is asked for', async () => {
      await service.listForUser(paginationQuery({ limit: 10 }));

      expect(db.friendship.findMany.mock.calls[0][0]?.where).toEqual({ AND: [{ ...MINE, AND: [COND] }, {}] });
    });

    it("listIncomingRequests asks the composer for its where clause, declaring the acting user's pending requests", async () => {
      await service.listIncomingRequests(paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.Friendship, Action.read, {
        addresseeId: ME,
        status: FriendshipStatus.Pending,
      });
      expect(db.friendship.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { addresseeId: ME, status: FriendshipStatus.Pending, AND: [COND] },
        }),
      );
    });

    // PROVISIONAL (#395). "My friendships" has no meaning for an actor with no
    // user behind it, and the refusal must not soften into an empty page. The
    // wide list used to ask for no user at all, and answered such an actor
    // with whatever its ceiling admitted.
    it.each([
      ['listForUser', (q: ReturnType<typeof paginationQuery>) => service.listForUser(q)],
      ['listIncomingRequests', (q: ReturnType<typeof paginationQuery>) => service.listIncomingRequests(q)],
    ])('%s refuses an actor kind with no user behind it, with a message about reading', async (_name, read) => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await read(paginationQuery({ limit: 10 })).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.friendship.findMany).not.toHaveBeenCalled();
    });

    // #372: both reads go through one shared paginate helper, so the snapshot
    // guarantee has to hold for each of them — this list is the view of exactly
    // the writes (a request accepted, a friendship removed) that would otherwise
    // land between the rows and the count.
    it.each([
      ['listForUser', (q: ReturnType<typeof paginationQuery>) => service.listForUser(q)],
      ['listIncomingRequests', (q: ReturnType<typeof paginationQuery>) => service.listIncomingRequests(q)],
    ])('%s reads rows and count in one REPEATABLE READ transaction', async (_name, read) => {
      await read(paginationQuery({ limit: 10 }));

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // The status filter narrows the rows, so it must narrow the count too — an
    // Accepted-only page whose `total` counted pending requests as well would
    // advertise pages that come back empty.
    it('counts through the same scoped, status-filtered where as the rows', async () => {
      db.friendship.count.mockResolvedValue(5);

      const page = await service.listForUser(
        Object.assign(paginationQuery({ limit: 10 }), { status: FriendshipStatus.Accepted }),
      );

      expect(db.friendship.count).toHaveBeenCalledWith({
        where: { AND: [{ ...MINE, AND: [COND] }, { status: FriendshipStatus.Accepted }] },
      });
      expect(page).toEqual({ rows: [], total: 5 });
    });

    // The incoming-requests read has a narrower scope than the wide list; a
    // count that lost the addressee clause would total every pending request on
    // the instance the caller may read.
    it('counts incoming requests through the addressee-scoped where', async () => {
      db.friendship.count.mockResolvedValue(2);

      await service.listIncomingRequests(paginationQuery({ limit: 10 }));

      expect(db.friendship.count).toHaveBeenCalledWith({
        where: { addresseeId: ME, status: FriendshipStatus.Pending, AND: [COND] },
      });
    });
  });
});
