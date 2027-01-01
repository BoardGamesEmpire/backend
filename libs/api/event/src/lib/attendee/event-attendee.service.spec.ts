import type { Event, EventAttendee, EventGame, GameCollection } from '@bge/database';
import {
  Action,
  ContentType,
  EventParticipationStatus,
  liveEventWhere,
  NominationStatus,
  Prisma,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { InviteSnapshot, OutstandingInviteRevocation } from '@bge/invites';
import { InviteService } from '@bge/invites';
import { LineupRemovalReason } from '@bge/notifications-service';
import type { UserAbilityCheck } from '@bge/permissions';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  makeEventAttendee,
  makeEventAttendeeGameList,
  MOCK_ACTING_USER_ID,
  paginationQuery,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ChatHostUnmutedEvent } from '../chat/events/chat.events';
import { ATTENDEE_USER_AND_ROLE_INCLUDE } from '../constants/attendee-user-and-role.constant';
import {
  GameRemovedFromEventEvent,
  NominationPausedEvent,
  NominationResumedEvent,
} from '../nomination/events/nomination.events';
import { makeOfferedGameEntry } from '../offered-game/offered-game.fixture';
import { OFFERED_GAME_ORDER, OFFERED_GAME_SELECT } from '../offered-game/offered-game.select';
import { OfferedGameService } from '../offered-game/offered-game.service';
import { lineupStillAhead } from './attendance';
import type { AddAttendeeDto } from './dto/add-attendee.dto';
import { EventAttendeeService } from './event-attendee.service';
import {
  AttendeeAddedEvent,
  AttendeeRemovedEvent,
  AttendeeRoleChangedEvent,
  AttendeeStatusUpdatedEvent,
  GameAddedToListEvent,
  GameRemovedFromListEvent,
} from './events/attendee.events';
import { OfferRefusal } from './offer-outcome';

const COND = { id: 'sentinel-condition' };

/** The event's row as the writes read it: neither cancelled nor archived unless a test says so (#956). */
const eventRow = (overrides: Partial<Event> = {}) =>
  ({ id: 'event-1', householdId: null, archivedAt: null, cancelledAt: null, ...overrides }) as Event;

describe('EventAttendeeService', () => {
  let service: EventAttendeeService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser'>>;
  let emitter: { emit: jest.Mock };
  let invites: jest.Mocked<
    Pick<InviteService, 'revokeOutstandingOfUserWithin' | 'revokeOutstandingSentByWithin' | 'emit'>
  >;
  let compose: jest.SpyInstance;
  let forAttendees: jest.SpyInstance;
  // The service's log lines by level: a refusal the route is specified to
  // give logs nothing at error level, and a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    permissions = { invalidateUser: jest.fn().mockResolvedValue(undefined) };
    emitter = { emit: jest.fn() };
    invites = {
      revokeOutstandingOfUserWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      revokeOutstandingSentByWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      emit: jest.fn(),
    };

    const ctx = await createTestingModuleWithDb({
      providers: [
        EventAttendeeService,
        // The REAL offered-game reads, so the selects and scopes asserted
        // below are the ones the attendee routes run (#1187).
        OfferedGameService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the reads actually run.
        ScopeComposer,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
        { provide: InviteService, useValue: invites },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(EventAttendeeService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
    forAttendees = jest.spyOn(ctx.module.get(OfferedGameService), 'forAttendees');

    // The writes run their statements on the transaction client; the mock
    // hands the callback the same delegates. The paged list read (#373) is the
    // array form, which resolves positionally. Nothing is supplied from the
    // attendee's list unless a test says so.
    unwrapTransaction(db);
    db.eventGameNomination.updateManyAndReturn.mockResolvedValue([]);
    db.eventGame.findMany.mockResolvedValue([]);
    // No attendee offers a game, and no offered game has base games or open
    // nominations, unless a test says so (#1187).
    db.eventAttendeeGameList.findMany.mockResolvedValue([]);
    db.gameExpansion.findMany.mockResolvedValue([]);
    // Each offered game also reads the acting user's wishlist (#1241).
    db.listEntry.findMany.mockResolvedValue([]);
    db.eventGameNomination.findMany.mockResolvedValue([]);
    // Every user an add names is a person unless a test says otherwise. The
    // invite checks' other reads find no row: the default policy and
    // preference, and no friendship.
    db.user.findUnique.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve({ id: args.where.id })) as never);
    // The event is live, before each write's lock and under it (#1065).
    db.event.count.mockResolvedValue(1);
    db.event.findUnique.mockResolvedValue(eventRow());
  });

  /** The status write's row: an attendee of event-1 who has not been removed. */
  const attendeeRow = (overrides: Partial<EventAttendee> = {}) =>
    makeEventAttendee({ id: 'att-1', eventId: 'event-1', userId: 'user-1', ...overrides });

  /**
   * The status an RSVP's transaction reads under the attendee row's lock, as
   * the status it replaces (#802). Every other raw query resolves no rows, as
   * the mock's default does.
   */
  const lockedStatus = (status: EventParticipationStatus, removedAt: Date | null = null) =>
    lockedAttendee({ status, removedAt });

  /**
   * The attendee row a write reads under its lock (#802, #1064), or none when
   * `row` is null. Every other raw query resolves no rows.
   */
  const lockedAttendee = (row: object | null) =>
    db.$queryRaw.mockImplementation(((query: unknown) =>
      Promise.resolve(/FROM event_attendees/.test(rawQueryText(query)) && row ? [row] : [])) as never);

  const recordNotFound = () =>
    new Prisma.PrismaClientKnownRequestError('No record was found', { code: 'P2025', clientVersion: 'test' });

  afterEach(() => {
    jest.clearAllMocks();
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  describe('EventAttendee resource', () => {
    // #512. A collection read, and composes like one; since #373 pages it, the
    // envelope guard stands behind it too. The rows do not change: the path's
    // event was already the filter, and the ceiling still clips it.
    it('getAttendees asks the composer for its where clause, declaring the path event as its scope', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);

      await service.getAttendees('event-1', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        eventId: 'event-1',
        removedAt: null,
      });
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: 'event-1', removedAt: null, AND: [COND] } }),
      );
    });

    // Attendees added together can share a `createdAt`; `id` keeps their order
    // the same between requests, and the same as the event detail's.
    it('getAttendees lists them in the order they joined, with id breaking ties', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);

      await service.getAttendees('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      );
    });

    // #373 pages a read that used to return every attendee of the event.
    it('getAttendees takes one page rather than the whole event', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);

      await service.getAttendees('event-1', paginationQuery({ page: 2, limit: 5 }));

      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5, skip: 5 }));
    });

    // A count through any other where, or outside the rows' snapshot, lets
    // `totalPages` promise a page that comes back short (#373).
    it('getAttendees counts through the same where as the rows, removed attendees excluded, in one REPEATABLE READ transaction', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);
      db.eventAttendee.count.mockResolvedValue(7);

      const page = await service.getAttendees('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventAttendee.count).toHaveBeenCalledWith({
        where: { eventId: 'event-1', removedAt: null, AND: [COND] },
      });
      expect(page).toEqual({ rows: [], total: 7 });

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // Paging must not turn a missing event into an empty page (#373): the
    // probe runs first, and outside the read's transaction.
    it('getAttendees throws NotFound for an event that does not exist, before any transaction', async () => {
      db.event.count.mockResolvedValue(0);

      await expect(service.getAttendees('missing', paginationQuery({ limit: 10 }))).rejects.toThrow(NotFoundException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('getAttendeeByUserId → read', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1' } as EventAttendee);

      await service.getAttendeeByUserId('event-1', 'user-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read);
    });

    it('addAttendee emits an AttendeeAddedEvent with the created row snapshot', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      abilityService.getActingUserId.mockReturnValue('user-host');
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-host' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(
        makeEventAttendee({ id: 'att-1', eventId: 'event-1', userId: null, guestName: 'Pat', invitedById: 'att-host' }),
      );

      await service.addAttendee('event-1', { guestName: 'Pat' });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(AttendeeAddedEvent.eventName);
      expect(emitted).toBeInstanceOf(AttendeeAddedEvent);
      expect(emitted.action).toBe('create');
      expect(emitted.subjectId).toBe('att-1');
      expect(emitted.before).toBeNull();
      expect(emitted.after).toEqual(
        expect.objectContaining({
          id: 'att-1',
          eventId: 'event-1',
          userId: null,
          guestName: 'Pat',
          invitedById: 'att-host',
        }),
      );
    });

    it('dates an attendee added with an answer, and not one added as invited (#1027)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      abilityService.getActingUserId.mockReturnValue('user-host');
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-host' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(
        makeEventAttendee({ id: 'att-1', eventId: 'event-1', userId: null, guestName: 'Pat' }),
      );

      await service.addAttendee('event-1', { guestName: 'Pat', status: EventParticipationStatus.Maybe });
      await service.addAttendee('event-1', { guestName: 'Sam' });

      const [answered, invited] = db.eventAttendee.create.mock.calls.map(([args]) => args.data);
      expect(answered.rsvpDate).toBeInstanceOf(Date);
      expect(invited.status).toBe(EventParticipationStatus.Invited);
      expect(invited.rsvpDate).toBeNull();
    });

    // An organizer's or moderator's delete names the roles they may remove,
    // so this clause is what refuses them the host's row.
    describe('removeAttendee', () => {
      const removedAt = new Date('2026-10-15T12:00:00Z');

      beforeEach(() => {
        db.event.count.mockResolvedValue(1);
        db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
        db.eventAttendee.update.mockResolvedValue({ id: 'att-1' } as EventAttendee);
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow({ removedAt }));
        lockedAttendee({ removedAt: null });
      });

      it('reads the row again under its lock, before the gated write (#1064)', async () => {
        await service.removeAttendee('event-1', 'att-1');

        // After the event's row, which comes first (#1065).
        const [, [attendeeLock]] = db.$queryRaw.mock.calls;
        expect(rawQueryText(attendeeLock)).toMatch(
          /^SELECT removed_at AS "removedAt" FROM event_attendees WHERE id = \? AND event_id = \? FOR NO KEY UPDATE$/,
        );
        expect((attendeeLock as unknown as Prisma.Sql).values).toEqual(['att-1', 'event-1']);
        expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
          db.eventAttendee.update.mock.invocationCallOrder[0],
        );
      });

      // Another removal committed between the first read and the lock: the
      // attendee is gone, so the answer is 404, not the refusal (403) the
      // update matching nothing would read as.
      it('answers 404 when the attendee is removed by the time the lock is held (#1064)', async () => {
        lockedAttendee({ removedAt: new Date() });
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(NotFoundException);
        expect(db.eventAttendee.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        // The 404 is the answer the route gives a lost race, not a failure (#238).
        expect(errorLog).not.toHaveBeenCalled();
      });

      it('answers 404 when the row is gone by the time the lock is held (#1064)', async () => {
        lockedAttendee(null);
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(NotFoundException);
        expect(db.eventAttendee.update).not.toHaveBeenCalled();
      });

      // The row is there and not removed under the lock, so a write that
      // matches nothing is the delete conditions refusing it.
      it('still answers 403 when the delete conditions refuse the write after the locked read, logged at debug (#1064, #238)', async () => {
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(
          new ForbiddenException(t('errors.attendee.forbidden_remove')),
        );
        expect(debugLog).toHaveBeenCalledWith(
          'Removing attendee att-1 from event event-1: the scoped write matched no row',
        );
        expect(errorLog).not.toHaveBeenCalled();
      });

      // The row stays, so the nominations and votes it made keep their
      // author. Marking it removed is the write the route gate binds: an
      // organizer's or moderator's delete names the roles they may remove, so
      // this clause is what refuses them the host's row.
      it('marks the row removed, under the delete conditions, instead of deleting it', async () => {
        await service.removeAttendee('event-1', 'att-1');

        expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
          ResourceType.EventAttendee,
          Action.delete,
        );
        expect(db.eventAttendee.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'att-1', removedAt: null, AND: [COND] },
            data: { removedAt: expect.any(Date) },
          }),
        );
        expect(db.eventAttendee.delete).not.toHaveBeenCalled();
      });

      // Event grants render only from the attendee's role, so deleting it is
      // what takes the event off the removed user's ability surface.
      it('deletes their role after the gated write, which reads it', async () => {
        await service.removeAttendee('event-1', 'att-1');

        expect(db.eventAttendeeRole.deleteMany).toHaveBeenCalledWith({ where: { eventAttendeeId: 'att-1' } });
        expect(db.eventAttendee.update.mock.invocationCallOrder[0]).toBeLessThan(
          db.eventAttendeeRole.deleteMany.mock.invocationCallOrder[0],
        );
      });

      // A host mute hangs off the attendee row, which a removal keeps, so it
      // would otherwise outlive the removal and greet them when they come back.
      it("clears the removed attendee's host mute, so adding them back starts clean (#1543)", async () => {
        await service.removeAttendee('event-1', 'att-1');

        expect(db.eventChatState.updateMany).toHaveBeenCalledWith({
          where: { attendeeId: 'att-1' },
          data: { hostMutedAt: null, hostMutedUntil: null },
        });
        expect(db.eventAttendee.update.mock.invocationCallOrder[0]).toBeLessThan(
          db.eventChatState.updateMany.mock.invocationCallOrder[0],
        );
      });

      it('answers 404 for an attendee already removed, and writes nothing', async () => {
        db.eventAttendee.findUnique.mockResolvedValue(null);

        await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(NotFoundException);
        expect(db.eventAttendee.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'att-1', eventId: 'event-1', removedAt: null } }),
        );
        expect(db.eventAttendee.update).not.toHaveBeenCalled();
      });

      it('emits an AttendeeRemovedEvent as an update of removedAt', async () => {
        abilityService.getActingUserId.mockReturnValue('user-host');
        await service.removeAttendee('event-1', 'att-1');

        const [name, emitted] = emitter.emit.mock.calls[0];
        expect(name).toBe(AttendeeRemovedEvent.eventName);
        expect(emitted).toBeInstanceOf(AttendeeRemovedEvent);
        expect(emitted.action).toBe('update');
        expect(emitted.subjectId).toBe('att-1');
        expect(emitted.before).toEqual(expect.objectContaining({ id: 'att-1', eventId: 'event-1', removedAt: null }));
        expect(emitted.after).toEqual(expect.objectContaining({ id: 'att-1', eventId: 'event-1', removedAt }));
        expect(emitted.actingUserId).toBe('user-host');
      });

      // A listener that rebuilds the removed user's abilities on this event
      // reads the cached graph; evicting after the emit lets it read the
      // graph the removal replaced (#1534).
      it("evicts the removed attendee's cached graph before announcing the removal (#1534)", async () => {
        const order: string[] = [];
        permissions.invalidateUser.mockImplementation(async () => {
          order.push('evict');
        });
        emitter.emit.mockImplementation((name: string) => {
          order.push(`emit:${name}`);
        });

        await service.removeAttendee('event-1', 'att-1');

        expect(order).toContain('evict');
        expect(order).toContain(`emit:${AttendeeRemovedEvent.eventName}`);
        expect(order.indexOf('evict')).toBeLessThan(order.indexOf(`emit:${AttendeeRemovedEvent.eventName}`));
      });

      // A removed attendee is out of the event, as one not attending is.
      it('pauses the nominations supplied from their list and deletes their scheduled games', async () => {
        db.eventGameNomination.updateManyAndReturn.mockImplementation((async (args: {
          where: { status: NominationStatus };
        }) => (args.where.status === NominationStatus.Open ? [{ id: 'nom-1' }] : [])) as never);
        db.eventGame.findMany.mockResolvedValue([{ id: 'eg-1' } as EventGame]);

        await service.removeAttendee('event-1', 'att-1');

        expect(db.eventGameNomination.updateManyAndReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { suppliedFrom: { is: { attendeeId: 'att-1' } }, status: NominationStatus.Open },
            data: { status: NominationStatus.Paused, pausedFrom: NominationStatus.Open },
          }),
        );
        expect(db.eventGame.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['eg-1'] } } });
        expect(emitter.emit).toHaveBeenCalledWith(NominationPausedEvent.eventName, expect.any(NominationPausedEvent));
        expect(emitter.emit).toHaveBeenCalledWith(
          GameRemovedFromEventEvent.eventName,
          expect.any(GameRemovedFromEventEvent),
        );
      });

      // Their invites end with the standing that sent them (#742). The
      // invite rows are locked after the event's row and the attendee's, the
      // order every invite transition on the event takes.
      it('removeAttendee revokes the invites the removed person sent, after their role goes, announcing them after commit (#742)', async () => {
        const revocation: OutstandingInviteRevocation = {
          count: 1,
          events: [{ eventName: 'invite.revoked', subjectId: 'invite-1' } as never],
        };
        // Recorded by hand: the mocked client and the invites mock keep
        // separate call counters, so `invocationCallOrder` cannot compare them.
        const order: string[] = [];
        db.eventAttendeeRole.deleteMany.mockImplementation((async () => (order.push('role'), { count: 1 })) as never);
        invites.revokeOutstandingOfUserWithin.mockImplementation(async () => (order.push('revoke'), revocation));
        let committed = false;
        db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => Promise<unknown>) => {
          const result = await work(db);
          committed = true;

          return result;
        }) as never);
        invites.emit.mockImplementation(() => expect(committed).toBe(true));

        await service.removeAttendee('event-1', 'att-1');

        expect(invites.revokeOutstandingOfUserWithin).toHaveBeenCalledWith(db, { eventId: 'event-1' }, 'user-1');
        expect(order).toEqual(['role', 'revoke']);
        expect(invites.emit).toHaveBeenCalledWith(revocation.events);
      });

      it('removeAttendee revokes no invites for an attendee added by name, who can send none (#742)', async () => {
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(
          attendeeRow({ userId: null, guestName: 'Pat', removedAt }),
        );

        await service.removeAttendee('event-1', 'att-1');

        expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
      });

      it('removeAttendee revokes nothing, and announces nothing, when the removal is refused (#742)', async () => {
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(ForbiddenException);

        expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
        expect(invites.emit).not.toHaveBeenCalled();
      });

      it('reports the games it deleted as left with the supplier, by the host who removed them (#769)', async () => {
        abilityService.getActingUserId.mockReturnValue('user-host');
        db.eventGame.findMany.mockResolvedValue([{ id: 'eg-1' } as EventGame]);

        await service.removeAttendee('event-1', 'att-1');

        const removedGame = emitter.emit.mock.calls.find(([name]) => name === GameRemovedFromEventEvent.eventName)?.[1];
        expect(removedGame.reason).toBe(LineupRemovalReason.SupplierLeft);
        expect(removedGame.actingUserId).toBe('user-host');
      });
    });

    describe('changeRole (#1171)', () => {
      const toCoHost = { role: SystemRole.EventCoHost } as const;
      const roleRow = (name: SystemRole) => ({ role: { name } });

      /** The row as the judging read selects it, in `role`, on a household's event. */
      const standing = (role: SystemRole | null) =>
        db.eventAttendee.findUniqueOrThrow.mockResolvedValueOnce({
          role: role === null ? null : roleRow(role),
          event: { householdId: 'hh-1', archivedAt: null },
        } as never);

      const changed = (overrides: object = {}) => ({
        ...attendeeRow(),
        role: roleRow(SystemRole.EventCoHost),
        ...overrides,
      });

      /** The row as the host mute's read selects it: no account's chat state unless a test says so. */
      const chatRow = (chatState: object | null = null) => ({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-1',
        status: EventParticipationStatus.Attending,
        role: {
          role: { name: SystemRole.EventCoHost, permissions: [{ permission: { slug: 'delete:event_chat_message' } }] },
        },
        event: { cancelledAt: null, archivedAt: null, policy: null },
        chatState,
      });

      const change = () => service.changeRole('event-1', 'att-1', toCoHost);

      beforeEach(() => {
        lockedAttendee({ removedAt: null });
        standing(SystemRole.EventParticipant);
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(changed() as never);
        db.eventAttendee.findUnique.mockResolvedValue(chatRow() as never);
      });

      const expectNothingDone = () => {
        expect(db.eventAttendeeRole.upsert).not.toHaveBeenCalled();
        expect(permissions.invalidateUser).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(invites.revokeOutstandingSentByWithin).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      };

      const subjectAs = (role: object | null) => ({ eventId: 'event-1', event: { householdId: 'hh-1' }, role });

      it('asks delete of the current role and create of the new one, under the row lock', async () => {
        const order: string[] = [];
        db.$queryRaw.mockImplementation(((query: unknown) => {
          const attendee = /FROM event_attendees/.test(rawQueryText(query));
          order.push(attendee ? 'attendee lock' : 'event lock');

          return Promise.resolve(attendee ? [{ removedAt: null }] : []);
        }) as never);
        abilityService.currentActorCan.mockImplementation((action) => {
          order.push(action);

          return true;
        });

        await change();

        expect(order).toEqual(['event lock', 'attendee lock', Action.delete, Action.create]);
        const [, [attendeeLock]] = db.$queryRaw.mock.calls;
        expect(rawQueryText(attendeeLock)).toMatch(
          /^SELECT removed_at AS "removedAt" FROM event_attendees WHERE id = \? AND event_id = \? FOR NO KEY UPDATE$/,
        );
        expect(abilityService.currentActorCan.mock.calls).toEqual([
          [Action.delete, ResourceType.EventAttendee, subjectAs(roleRow(SystemRole.EventParticipant))],
          [Action.create, ResourceType.EventAttendee, subjectAs(roleRow(SystemRole.EventCoHost))],
        ]);
        expect(db.eventAttendeeRole.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { eventAttendeeId: 'att-1' },
            update: { role: { connect: { name: SystemRole.EventCoHost } } },
          }),
        );
      });

      it.each([Action.delete, Action.create])('answers 403 when %s is refused, and writes nothing', async (refused) => {
        abilityService.currentActorCan.mockImplementation((action) => action !== refused);

        await expect(change()).rejects.toThrow(new ForbiddenException(t('errors.attendee.forbidden_change_role')));
        expectNothingDone();
      });

      it.each([Action.delete, Action.create])(
        "answers 403 when the caller's grants as they stand now no longer allow %s, whatever the request loaded (#1171)",
        async (withdrawn) => {
          const callerCan = jest.fn((action: Action) => action !== withdrawn);
          abilityService.userAbilityWithin.mockResolvedValue(callerCan as never);

          await expect(change()).rejects.toThrow(new ForbiddenException(t('errors.attendee.forbidden_change_role')));
          expect(abilityService.userAbilityWithin).toHaveBeenCalledWith(db, MOCK_ACTING_USER_ID);
          expectNothingDone();
        },
      );

      it('gives an attendee with no role row one', async () => {
        db.eventAttendee.findUniqueOrThrow.mockReset();
        standing(null);
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(changed() as never);

        await change();

        expect(abilityService.currentActorCan).toHaveBeenCalledWith(
          Action.delete,
          ResourceType.EventAttendee,
          subjectAs(null),
        );
        expect(db.eventAttendeeRole.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: {
              eventAttendee: { connect: { id: 'att-1' } },
              role: { connect: { name: SystemRole.EventCoHost } },
            },
          }),
        );
        expect(emitter.emit).toHaveBeenCalledWith(
          AttendeeRoleChangedEvent.eventName,
          expect.objectContaining({ before: expect.objectContaining({ role: null }) }),
        );
      });

      describe("the host's row", () => {
        beforeEach(() => {
          db.eventAttendee.findUniqueOrThrow.mockReset();
          standing(SystemRole.EventHost);
        });

        it('is refused with ATTENDEE_HOST_ROLE_FIXED, 409', async () => {
          const refusal = await change().catch((error: unknown) => error);

          expect(refusal).toBeInstanceOf(CodedHttpException);
          expect(refusal).toMatchObject({ status: Http.Conflict, code: 'ATTENDEE_HOST_ROLE_FIXED' });
          expectNothingDone();
        });

        it('is refused with 403 to someone who may not change it anyway', async () => {
          abilityService.currentActorCan.mockReturnValue(false);

          await expect(change()).rejects.toThrow(ForbiddenException);
          expectNothingDone();
        });
      });

      it.each<[string, object | null]>([
        ['is removed', { removedAt: new Date() }],
        ['is gone', null],
      ])('answers 404 when the attendee %s by the time the lock is held', async (_what, row) => {
        lockedAttendee(row);

        await expect(change()).rejects.toThrow(NotFoundException);
        expectNothingDone();
      });

      it('writes nothing and emits nothing for the role already held', async () => {
        db.eventAttendee.findUniqueOrThrow.mockReset();
        standing(SystemRole.EventCoHost);
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(changed() as never);

        await expect(change()).resolves.toMatchObject({ id: 'att-1', availableGames: [] });
        expectNothingDone();
      });

      it('answers the attendee with the new role, as read after the write', async () => {
        const order: string[] = [];
        db.eventAttendeeRole.upsert.mockImplementation((async () => order.push('write')) as never);
        db.eventAttendee.findUniqueOrThrow.mockReset();
        standing(SystemRole.EventParticipant);
        db.eventAttendee.findUniqueOrThrow.mockImplementation((async () => (order.push('read'), changed())) as never);

        await expect(change()).resolves.toMatchObject({ role: roleRow(SystemRole.EventCoHost) });
        expect(order).toEqual(['write', 'read']);
        expect(db.eventAttendee.findUniqueOrThrow).toHaveBeenLastCalledWith({
          where: { id: 'att-1' },
          include: ATTENDEE_USER_AND_ROLE_INCLUDE,
        });
      });

      it('evicts the cached graph, then announces the change, the ended host mute and the revoked invites, after the commit', async () => {
        const order: string[] = [];
        const revoked = [{ eventName: 'invite.revoked', subjectId: 'invite-1' } as never];
        db.eventAttendee.findUnique.mockResolvedValue(
          chatRow({ hostMutedAt: new Date('2026-12-01T00:00:00Z'), hostMutedUntil: null }) as never,
        );
        db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => Promise<unknown>) => {
          const result = await work(db);
          order.push('commit');

          return result;
        }) as never);
        permissions.invalidateUser.mockImplementation(async () => void order.push('evict'));
        emitter.emit.mockImplementation((name: string) => order.push(name));
        invites.revokeOutstandingSentByWithin.mockResolvedValue({ count: 1, events: revoked });
        invites.emit.mockImplementation(() => void order.push('invites'));

        await change();

        expect(order).toEqual([
          'commit',
          'evict',
          AttendeeRoleChangedEvent.eventName,
          ChatHostUnmutedEvent.eventName,
          'invites',
        ]);
        expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
        expect(invites.emit).toHaveBeenCalledWith(revoked);

        const ids = { id: 'att-1', eventId: 'event-1', userId: 'user-1' };
        expect(emitter.emit.mock.calls[0][1]).toMatchObject({
          before: { ...ids, role: SystemRole.EventParticipant },
          after: { ...ids, role: SystemRole.EventCoHost },
          actingUserId: MOCK_ACTING_USER_ID,
          subjectId: 'att-1',
        });
      });

      it("doesn't fail a committed change when a listener throws, and still announces the rest", async () => {
        emitter.emit.mockImplementation(() => {
          throw new Error('listener down');
        });

        await expect(change()).resolves.toMatchObject({ id: 'att-1' });
        expect(invites.emit).toHaveBeenCalled();
      });

      it('changes the role of an attendee with no account, and touches no invites', async () => {
        db.eventAttendee.findUniqueOrThrow.mockReset();
        standing(SystemRole.EventParticipant);
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(changed({ userId: null, guestName: 'Pat' }) as never);
        db.eventAttendee.findUnique.mockResolvedValue({ ...chatRow(), userId: null } as never);

        await expect(change()).resolves.toMatchObject({ userId: null });
        expect(db.eventAttendeeRole.upsert).toHaveBeenCalled();
        expect(invites.revokeOutstandingSentByWithin).not.toHaveBeenCalled();
      });

      describe('the invites the attendee sent (#1522)', () => {
        const ROLE_NAMES: Record<string, string> = {
          'role-cohost': SystemRole.EventCoHost,
          'role-drift': SystemRole.Owner,
        };
        const invite = (roleId: string | null) => ({ id: 'invite-1', inviterId: 'user-1', roleId }) as InviteSnapshot;
        let senderCan: jest.Mock<boolean, Parameters<UserAbilityCheck>>;

        beforeEach(() => {
          senderCan = jest.fn().mockReturnValue(true);
          // The sender's grants only: the caller's own are asked for too, and allow the change.
          abilityService.userAbilityWithin.mockImplementation((async (_tx: unknown, userId: string) =>
            userId === 'user-1' ? senderCan : () => true) as never);
          db.role.findUnique.mockImplementation(((args: { where: { id: string } }) =>
            Promise.resolve({ name: ROLE_NAMES[args.where.id] })) as never);
          db.event.findUnique.mockResolvedValue({ householdId: 'hh-1', policy: null, attendees: [] } as never);
        });

        /** How often the sender's grants were loaded. */
        const senderAsked = () =>
          abilityService.userAbilityWithin.mock.calls.filter(([, userId]) => userId === 'user-1').length;

        /** Changes the role, answering what `keep` said of each invite offered it, in turn. */
        const keptOf = async (...roleIds: (string | null)[]) => {
          const kept: boolean[] = [];
          invites.revokeOutstandingSentByWithin.mockImplementation(async (_tx, _scope, _inviterId, keep) => {
            for (const roleId of roleIds) {
              kept.push(await keep(invite(roleId)));
            }

            return { count: 0, events: [] };
          });
          await change();

          return kept;
        };

        it('stay only where the attendee could still send them', async () => {
          // The invite grant holds; the one that gives out a co-host does not.
          senderCan.mockImplementation((_action, type) => type === ResourceType.Invite);

          await expect(keptOf('role-cohost', null)).resolves.toEqual([false, true]);
          expect(invites.revokeOutstandingSentByWithin).toHaveBeenCalledWith(
            db,
            { eventId: 'event-1' },
            'user-1',
            expect.any(Function),
          );
        });

        it.each([true, false])('are asked about once per role offered, when the answer is %s', async (answer) => {
          senderCan.mockReturnValue(answer);

          await expect(keptOf('role-cohost', 'role-cohost', null, null)).resolves.toEqual(Array(4).fill(answer));

          // One offering no role is a participant's, and reads no role.
          expect(senderAsked()).toBe(2);
          expect(db.role.findUnique).toHaveBeenCalledTimes(1);
          expect(db.event.findUnique).toHaveBeenCalledTimes(1);
        });

        it('are left alone when they offer a role no attendee can hold, and the change still commits', async () => {
          await expect(keptOf('role-drift')).resolves.toEqual([true]);

          expect(senderAsked()).toBe(0);
          expect(emitter.emit).toHaveBeenCalledWith(AttendeeRoleChangedEvent.eventName, expect.anything());
        });
      });
    });

    it('updateStatus → update', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));

      await service.updateStatus('event-1', 'att-1', { status: 'Attending' } as never);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventAttendee,
        Action.update,
      );
      expect(db.eventAttendee.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'att-1', removedAt: null, AND: [COND] } }),
      );
    });

    // Not attending takes the attendee out of the event: the nominations of
    // games from their list pause, whoever made them, and the scheduled
    // ones are deleted, in the transaction that writes the RSVP.
    it('updateStatus to NotAttending pauses the nominations supplied from their list and deletes their scheduled games', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.Attending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.NotAttending }));
      db.eventGameNomination.updateManyAndReturn.mockImplementation((async (args: {
        where: { status: NominationStatus };
      }) => (args.where.status === NominationStatus.AwaitingApproval ? [{ id: 'nom-2' }] : [])) as never);
      db.eventGame.findMany.mockResolvedValue([{ id: 'eg-1', eventId: 'event-1' } as EventGame]);

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.NotAttending });

      for (const status of [NominationStatus.Open, NominationStatus.AwaitingApproval]) {
        expect(db.eventGameNomination.updateManyAndReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { suppliedFrom: { is: { attendeeId: 'att-1' } }, status },
            data: { status: NominationStatus.Paused, pausedFrom: status },
          }),
        );
      }

      expect(db.eventGame.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { suppliedBy: { is: { attendeeId: 'att-1' } }, ...lineupStillAhead(expect.any(Date)) },
        }),
      );
      expect(db.eventGame.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['eg-1'] } } });

      const paused = emitter.emit.mock.calls.find(([name]) => name === NominationPausedEvent.eventName)?.[1];
      expect(paused).toBeInstanceOf(NominationPausedEvent);
      expect(paused.before).toEqual({ id: 'nom-2', eventId: 'event-1', status: NominationStatus.AwaitingApproval });
      expect(paused.after).toEqual({ id: 'nom-2', eventId: 'event-1', status: NominationStatus.Paused });

      const removedGame = emitter.emit.mock.calls.find(([name]) => name === GameRemovedFromEventEvent.eventName)?.[1];
      expect(removedGame).toBeInstanceOf(GameRemovedFromEventEvent);
      expect(removedGame.action).toBe('delete');
      expect(removedGame.subjectId).toBe('eg-1');
    });

    // The notification tells the table why a game left and spares whoever
    // acted, so the domain event names both (#769).
    it('updateStatus to NotAttending reports its games as left with the supplier, by the user who answered', async () => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.Attending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.NotAttending }));
      db.eventGame.findMany.mockResolvedValue([{ id: 'eg-1', eventId: 'event-1' } as EventGame]);

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.NotAttending });

      const removedGame = emitter.emit.mock.calls.find(([name]) => name === GameRemovedFromEventEvent.eventName)?.[1];
      expect(removedGame.reason).toBe(LineupRemovalReason.SupplierLeft);
      expect(removedGame.actingUserId).toBe('user-1');
    });

    it('updateStatus reports no acting user for an actor with no user behind it (#769)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException();
      });
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.Attending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.NotAttending }));
      db.eventGame.findMany.mockResolvedValue([{ id: 'eg-1', eventId: 'event-1' } as EventGame]);

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.NotAttending });

      const removedGame = emitter.emit.mock.calls.find(([name]) => name === GameRemovedFromEventEvent.eventName)?.[1];
      expect(removedGame.actingUserId).toBeNull();
    });

    // A date write in flight finishes before the lineups are judged, and
    // the event's row is locked before any nomination: removing a date writes
    // to the nominations that name it while holding that row. It comes first,
    // before the attendee's own row, so a deleted event is refused before
    // anything is locked for the write (#1065).
    it("updateStatus locks the event's row first, before the RSVP write and any nomination it pauses", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.Attending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.NotAttending }));

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.NotAttending });

      // The attendee row's lock (#802) comes after it, once. The supplier
      // sync takes the event's row again, so it holds even for a caller that
      // skipped it, before any nomination (#551), then their offers'
      // collection entries (#1221).
      const [[datesLock], [attendeeLock], [syncLock], [collectionLock]] = db.$queryRaw.mock.calls;
      expect(db.$queryRaw).toHaveBeenCalledTimes(4);
      expect(rawQueryText(collectionLock)).toMatch(/FOR SHARE OF c$/);
      expect(rawQueryText(datesLock)).toMatch(/^SELECT id FROM events WHERE id = \? FOR SHARE$/);
      expect((datesLock as unknown as Prisma.Sql).values).toEqual(['event-1']);
      expect(rawQueryText(attendeeLock)).toMatch(/FROM event_attendees/);
      expect(rawQueryText(syncLock)).toMatch(/^SELECT id FROM events WHERE id = \? FOR SHARE$/);
      expect(db.$queryRaw.mock.invocationCallOrder[2]).toBeLessThan(
        db.eventGameNomination.updateManyAndReturn.mock.invocationCallOrder[0],
      );
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.eventAttendee.update.mock.invocationCallOrder[0],
      );
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.eventGameNomination.updateManyAndReturn.mock.invocationCallOrder[0],
      );
    });

    // A removal from the collection, or an add-back, writes the collection
    // entry's row and then the nominations it supplies, and never touches the
    // attendee's row. Holding the collection entries of the attendee's offers
    // before any nomination update makes the two take turns: whichever comes
    // second reads what the first committed, so an attendee coming back never
    // resumes a nomination of a game removed a moment before, and one leaving
    // pauses a nomination an add-back resumed a moment before (#1221).
    it.each([
      { change: 'leaving', from: EventParticipationStatus.Attending, to: EventParticipationStatus.NotAttending },
      { change: 'coming back', from: EventParticipationStatus.NotAttending, to: EventParticipationStatus.Attending },
    ])(
      "syncSuppliedGames holds their offers' collection entries before any nomination update, on $change (#1221)",
      async ({ from, to }) => {
        db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
        db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: to }));
        const order: string[] = [];
        let collectionLock: unknown;
        db.$queryRaw.mockImplementation(((query: unknown) => {
          const text = rawQueryText(query);
          if (/FOR SHARE OF c$/.test(text)) {
            collectionLock = query;
            order.push('collection entries');
          }

          return Promise.resolve(/FROM event_attendees/.test(text) ? [{ status: from, removedAt: null }] : []);
        }) as never);
        db.eventGameNomination.updateManyAndReturn.mockImplementation((async () => {
          order.push('nominations');
          return [];
        }) as never);

        await service.updateStatus('event-1', 'att-1', { status: to });

        expect(rawQueryText(collectionLock)).toMatch(
          /^SELECT c\.id FROM attendee_game_lists l JOIN game_collections c ON c\.id = l\.collection_id WHERE l\.attendee_id = \? ORDER BY c\.id FOR SHARE OF c$/,
        );
        expect((collectionLock as Prisma.Sql).values).toEqual(['att-1']);
        expect(order).toEqual(['collection entries', 'nominations', 'nominations']);
      },
    );

    // Their paused nominations return to the status each paused from; the
    // deleted scheduled games are not restored.
    it('updateStatus back to Attending resumes the paused nominations and deletes nothing', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.NotAttending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));
      db.eventGameNomination.updateManyAndReturn.mockImplementation((async (args: {
        where: { pausedFrom: NominationStatus };
      }) => (args.where.pausedFrom === NominationStatus.Open ? [{ id: 'nom-1' }] : [])) as never);

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending });

      for (const status of [NominationStatus.Open, NominationStatus.AwaitingApproval]) {
        expect(db.eventGameNomination.updateManyAndReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              suppliedFrom: { is: { attendeeId: 'att-1', collection: { is: { deletedAt: null } } } },
              status: NominationStatus.Paused,
              pausedFrom: status,
            },
            data: { status, pausedFrom: null },
          }),
        );
      }

      expect(db.eventGame.findMany).not.toHaveBeenCalled();
      expect(db.eventGame.deleteMany).not.toHaveBeenCalled();

      const resumed = emitter.emit.mock.calls.find(([name]) => name === NominationResumedEvent.eventName)?.[1];
      expect(resumed).toBeInstanceOf(NominationResumedEvent);
      expect(resumed.before).toEqual({ id: 'nom-1', eventId: 'event-1', status: NominationStatus.Paused });
      expect(resumed.after).toEqual({ id: 'nom-1', eventId: 'event-1', status: NominationStatus.Open });
    });

    // A game removed from its owner's collection is supplied by nobody, so its
    // nominations stay paused when the attendee is back, and resume only when
    // the game is added back. Leaving pauses them whatever the collection
    // entry's state, so an attendee who left and whose game was removed has
    // them paused either way (#1221).
    it('syncSuppliedGames resumes only nominations whose collection entry is live when the attendee is back (#1221)', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.NotAttending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending });

      expect(db.eventGameNomination.updateManyAndReturn).toHaveBeenCalledTimes(2);
      for (const [args] of db.eventGameNomination.updateManyAndReturn.mock.calls) {
        expect(args).toEqual(
          expect.objectContaining({
            where: expect.objectContaining({
              suppliedFrom: {
                is: expect.objectContaining({
                  attendeeId: 'att-1',
                  collection: { is: { deletedAt: null } },
                }),
              },
            }),
          }),
        );
      }
    });

    it('updateStatus emits an AttendeeStatusUpdatedEvent carrying the status transition', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(AttendeeStatusUpdatedEvent.eventName);
      expect(emitted).toBeInstanceOf(AttendeeStatusUpdatedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.subjectId).toBe('att-1');
      expect(emitted.before).toEqual({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-1',
        status: EventParticipationStatus.Invited,
      });
      expect(emitted.after).toEqual({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-1',
        status: EventParticipationStatus.Attending,
      });
    });

    // Read before the lock, two RSVPs racing each other would both report the
    // status neither left, and the listener would take the second for an RSVP
    // sent again unchanged (#802).
    it("updateStatus reports the status it replaced as read under the attendee row's lock, before the write (#802)", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.NotAttending);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending });

      // After the event's row, which comes first (#1065).
      const [, [attendeeLock]] = db.$queryRaw.mock.calls;
      expect(rawQueryText(attendeeLock)).toMatch(
        /^SELECT status, notes, removed_at AS "removedAt" FROM event_attendees WHERE id = \? FOR NO KEY UPDATE$/,
      );
      expect((attendeeLock as unknown as Prisma.Sql).values).toEqual(['att-1']);
      expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
        db.eventAttendee.update.mock.invocationCallOrder[0],
      );

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.before.status).toBe(EventParticipationStatus.NotAttending);
    });

    // The attendee's removal committed between the first read and the lock:
    // they are gone, so the answer is 404, not the refusal (403) the update
    // matching nothing would read as.
    it('updateStatus answers 404 when the attendee is removed by the time the lock is held (#1064)', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited, new Date());
      db.eventAttendee.update.mockRejectedValue(recordNotFound());

      await expect(
        service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending }),
      ).rejects.toThrow(NotFoundException);
      expect(db.eventAttendee.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('updateStatus still answers 403 when the update conditions refuse the write after the locked read, logged at debug (#1064, #238)', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited);
      db.eventAttendee.update.mockRejectedValue(recordNotFound());

      await expect(
        service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending }),
      ).rejects.toThrow(new ForbiddenException(t('errors.attendee.forbidden_update')));
      expect(debugLog).toHaveBeenCalledWith(
        'Updating the RSVP of attendee att-1 in event event-1: the scoped write matched no row',
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('updateStatus carries who acted on the RSVP (#802)', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({
        id: 'att-1',
        userId: 'user-1',
      } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));

      await service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending });

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.actingUserId).toBe(MOCK_ACTING_USER_ID);
    });

    // `rsvpDate` dates the current answer, and moves only when the answer
    // does (#1027). A send that changes neither the status nor the notes
    // emits nothing (#903); the update still runs, so its ceiling still
    // refuses one the caller may not make.
    describe('updateStatus (#1027, #903)', () => {
      const send = (status: EventParticipationStatus, notes?: string) =>
        service.updateStatus('event-1', 'att-1', notes === undefined ? { status } : { status, notes });

      const written = () => db.eventAttendee.update.mock.calls[0][0].data;

      const statusEvents = () =>
        emitter.emit.mock.calls.filter(([name]) => name === AttendeeStatusUpdatedEvent.eventName).map(([, e]) => e);

      beforeEach(() => {
        db.event.count.mockResolvedValue(1);
        db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
        db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));
      });

      it('Invited → Maybe dates the answer', async () => {
        lockedAttendee({ status: EventParticipationStatus.Invited, notes: null, removedAt: null });

        await send(EventParticipationStatus.Maybe);

        expect(written().rsvpDate).toBeInstanceOf(Date);
      });

      it('Attending → Maybe re-dates it', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: null, removedAt: null });

        await send(EventParticipationStatus.Maybe);

        expect(written().rsvpDate).toBeInstanceOf(Date);
      });

      it('Maybe → Invited clears it', async () => {
        lockedAttendee({ status: EventParticipationStatus.Maybe, notes: null, removedAt: null });

        await send(EventParticipationStatus.Invited);

        expect(written().rsvpDate).toBeNull();
      });

      it('the same status again leaves the date and emits nothing', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: null, removedAt: null });

        await send(EventParticipationStatus.Attending);

        expect(written().rsvpDate).toBeUndefined();
        expect(statusEvents()).toEqual([]);
      });

      // With no column to write, Prisma reads the row through the ceiling
      // rather than writing it, so updatedAt does not move (#903).
      it('a send that changes nothing writes no column', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: 'a', removedAt: null });

        await send(EventParticipationStatus.Attending, 'a');

        expect(JSON.parse(JSON.stringify(written()))).toEqual({});
      });

      it('a notes-only edit writes the notes and not the status', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: 'a', removedAt: null });

        await send(EventParticipationStatus.Attending, 'b');

        expect(written().status).toBeUndefined();
        expect(written().notes).toBe('b');
      });

      it('a notes-only edit keeps the date and emits with notes in the snapshot', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: 'a', removedAt: null });
        db.eventAttendee.update.mockResolvedValue(
          attendeeRow({ status: EventParticipationStatus.Attending, notes: 'b' }),
        );

        await send(EventParticipationStatus.Attending, 'b');

        expect(written().rsvpDate).toBeUndefined();
        const [emitted] = statusEvents();
        expect(emitted.before).toEqual(
          expect.objectContaining({ status: EventParticipationStatus.Attending, notes: 'a' }),
        );
        expect(emitted.after).toEqual(
          expect.objectContaining({ status: EventParticipationStatus.Attending, notes: 'b' }),
        );
      });

      it('a status change without a notes change carries no notes in the snapshot', async () => {
        lockedAttendee({ status: EventParticipationStatus.Invited, notes: 'a', removedAt: null });

        await send(EventParticipationStatus.Attending, 'a');

        const [emitted] = statusEvents();
        expect('notes' in emitted.before).toBe(false);
        expect('notes' in emitted.after).toBe(false);
      });

      it('notes left out are unchanged, not cleared', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: 'a', removedAt: null });

        await send(EventParticipationStatus.Attending);

        expect(written().notes).toBeUndefined();
        expect(statusEvents()).toEqual([]);
      });

      it('compares against the row read under the lock, not the read before it', async () => {
        db.eventAttendee.findUnique.mockResolvedValue({
          id: 'att-1',
          userId: 'user-1',
          status: EventParticipationStatus.Maybe,
        } as EventAttendee);
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: null, removedAt: null });

        await send(EventParticipationStatus.Attending);

        expect(statusEvents()).toEqual([]);
      });

      it('a same-status send outside the update ceiling still answers 403', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: null, removedAt: null });
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(send(EventParticipationStatus.Attending)).rejects.toThrow(ForbiddenException);
      });
    });

    it('throws NotFound when removing a non-existent attendee', async () => {
      db.eventAttendee.findUnique.mockResolvedValue(null);
      await expect(service.removeAttendee('event-1', 'att-1')).rejects.toThrow(NotFoundException);
    });

    // The removed user's cached graph still carries the event role until it
    // is rebuilt, so without the eviction a removed co-host keeps co-hosting
    // for the cache's lifetime.
    it("removeAttendee evicts the removed user's cached permission graph", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.eventAttendee.update.mockResolvedValue({ id: 'att-1' } as EventAttendee);
      db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow({ removedAt: new Date() }));
      lockedAttendee({ removedAt: null });

      await service.removeAttendee('event-1', 'att-1');

      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
    });
  });

  // Every registered user is invited instead, and becomes an attendee by
  // accepting (#742). The direct add keeps placing a person without one, by
  // name.
  describe('the direct add, for people without an account (#742)', () => {
    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-actor');
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-actor' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(
        makeEventAttendee({ id: 'att-new', eventId: 'event-1', userId: null, guestName: 'Pat' }),
      );
    });

    it('the direct add refuses a userId with ATTENDEE_USER_NEEDS_INVITE', async () => {
      const attempt = service.addAttendee('event-1', { userId: 'user-2', guestName: 'Pat' });

      await expect(attempt).rejects.toThrow(
        new CodedHttpException(Http.BadRequest, 'ATTENDEE_USER_NEEDS_INVITE', t('errors.attendee.user_needs_invite')),
      );
      await expect(attempt).rejects.toMatchObject({ code: 'ATTENDEE_USER_NEEDS_INVITE', status: Http.BadRequest });
      // Refused for its shape, before anything is read about the event or the user.
      expect(db.event.findUnique).not.toHaveBeenCalled();
      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.eventAttendee.create).not.toHaveBeenCalled();
      expect(db.eventAttendee.update).not.toHaveBeenCalled();
    });

    it("refuses the caller's own userId the same way", async () => {
      await expect(service.addAttendee('event-1', { userId: 'user-actor' })).rejects.toMatchObject({
        code: 'ATTENDEE_USER_NEEDS_INVITE',
      });
      expect(db.eventAttendee.create).not.toHaveBeenCalled();
    });

    // A client that writes an unset field as null or '' names nobody, so the
    // body adds a person by name rather than meeting the invite refusal (#742).
    it.each([null, ''])('adds by name when userId is %p', async (userId) => {
      await service.addAttendee('event-1', { userId, guestName: 'Pat' } as unknown as AddAttendeeDto);

      expect(db.eventAttendee.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ guestName: 'Pat' }) }),
      );
    });

    it('requires a name, with 400', async () => {
      await expect(service.addAttendee('event-1', { guestName: '' })).rejects.toThrow(
        new BadRequestException(t('errors.attendee.name_required')),
      );
      expect(db.eventAttendee.create).not.toHaveBeenCalled();
    });

    it('asks nothing about a person added by name', async () => {
      await service.addAttendee('event-1', { guestName: 'Pat' });

      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.eventAttendee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ guestName: 'Pat', invitedBy: { connect: { id: 'att-actor' } } }),
        }),
      );
    });

    // Someone added by name has no account, so no cached graph to evict.
    it('evicts nobody', async () => {
      await service.addAttendee('event-1', { guestName: 'Pat' });

      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });
  });

  describe('addAttendee authorization (#539)', () => {
    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-actor');
      db.event.findUnique.mockResolvedValue(eventRow({ householdId: 'hh-1' }));
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-actor' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(
        makeEventAttendee({ id: 'att-new', eventId: 'event-1', userId: null, guestName: 'Pat' }),
      );
    });

    // The route's policy check judges a create on EventAttendee by type
    // alone, so a host of any event passes it for every event. The row about
    // to be written names its event, its household and its role, and those
    // are what the grants bind to. Which roles each grant gives out is the
    // catalog's, and the ability factory's spec holds it to that.
    it('checks the create against the event it adds to and the role it writes', async () => {
      await service.addAttendee('event-1', { guestName: 'Pat', role: SystemRole.EventCoHost });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventAttendee, {
        eventId: 'event-1',
        event: { householdId: 'hh-1' },
        role: { role: { name: SystemRole.EventCoHost } },
      });
    });

    it('checks, and writes, the participant role when the request names none', async () => {
      await service.addAttendee('event-1', { guestName: 'Pat' });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
        Action.create,
        ResourceType.EventAttendee,
        expect.objectContaining({ role: { role: { name: SystemRole.EventParticipant } } }),
      );
      expect(db.eventAttendee.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            role: { create: { role: { connect: { name: SystemRole.EventParticipant } } } },
          }),
        }),
      );
    });

    it('refuses before writing when the instance check denies', async () => {
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.addAttendee('event-1', { guestName: 'Pat', role: SystemRole.EventCoHost })).rejects.toThrow(
        ForbiddenException,
      );
      expect(db.eventAttendee.create).not.toHaveBeenCalled();
    });
  });

  describe('EventAttendeeGameList resource', () => {
    // #512 composed it; #1001 pages it, through the same read as the
    // offered-games route, with the attendee fixed. The attendee's own clause
    // drops their entries the moment they're removed, as the event-wide read
    // does (#1187).
    it("pages one attendee's offered games in title order, removed entries left out (#1001)", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.eventAttendeeGameList.findMany.mockResolvedValue([makeOfferedGameEntry('gl-2')] as never);
      db.eventAttendeeGameList.count.mockResolvedValue(3);

      const page = await service.getGameList('event-1', 'att-1', paginationQuery({ page: 2, limit: 1 }));

      const scope = {
        attendeeId: 'att-1',
        removedAt: null,
        collection: { is: { deletedAt: null, productId: null } },
        attendee: { is: { eventId: 'event-1', removedAt: null } },
      };
      const where = { ...scope, AND: [COND] };
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendeeGameList, Action.read, scope);
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith({
        where,
        select: OFFERED_GAME_SELECT,
        orderBy: OFFERED_GAME_ORDER,
        skip: 1,
        take: 1,
      });
      expect(db.eventAttendeeGameList.count).toHaveBeenCalledWith({ where });
      expect(batchTransactionCall(db).options).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
      expect(page.total).toBe(3);
      expect(page.rows.map((row) => row.id)).toEqual(['gl-2']);
      expect(page.rows[0].supplies).toEqual({ nominations: 0, lineup: 0 });
    });

    it('answers 404 for an attendee not on the event, before reading their games', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue(null);

      await expect(service.getGameList('event-1', 'att-x', paginationQuery())).rejects.toThrow(NotFoundException);
      expect(db.eventAttendeeGameList.findMany).not.toHaveBeenCalled();
    });

    // The owner's rating, comment, play count and quantity are theirs, not
    // the event's. One select serves every site, and naming its collection
    // keys pins them, so a column added to GameCollection reaches none.
    it('serves no collection column beyond id and medium at any offered-game site (#1185)', async () => {
      expect(Object.keys(OFFERED_GAME_SELECT.collection.select)).toEqual(['id', 'medium', 'platformGame']);

      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);
      db.eventAttendeeGameList.update.mockResolvedValue(makeOfferedGameEntry('gl-2') as never);

      await service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });
      db.eventAttendeeGameList.findFirst.mockResolvedValue(
        makeEventAttendeeGameList('att-1', 'col-2', { id: 'gl-2', removedAt: new Date('2026-10-15T12:00:00Z') }),
      );
      await service.addGameToList('event-1', 'att-1', { collectionId: 'col-2' });

      const [created] = db.eventAttendeeGameList.create.mock.calls[0];
      const [revived] = db.eventAttendeeGameList.update.mock.calls[0];
      expect(created).toEqual(expect.objectContaining({ select: OFFERED_GAME_SELECT }));
      expect(created).not.toHaveProperty('include');
      expect(revived).toEqual(expect.objectContaining({ select: OFFERED_GAME_SELECT }));
      expect(revived).not.toHaveProperty('include');
    });

    it('answers the add with the offered game, its base games and supplies read (#1187)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockResolvedValue(
        makeOfferedGameEntry('gl-1', 'game-exp', 'att-1', ContentType.Expansion) as never,
      );
      // The base game has a platform game on the offered one's platform, so the
      // entry names it (#1391).
      db.gameExpansion.findMany.mockResolvedValue([
        {
          expansionGameId: 'game-exp',
          baseGameId: 'game-base',
          baseGame: { platformGames: [{ platformId: 'plat-1' }] },
        },
      ] as never);

      const entry = await service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      expect(entry.id).toBe('gl-1');
      expect(entry.collection.platformGame.game.baseGames).toEqual([{ gameId: 'game-base', isStandalone: false }]);
      expect(entry.supplies).toEqual({ nominations: 0, lineup: 0 });
    });

    it('addGameToList emits a GameAddedToListEvent (create) for the new row', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);

      await service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(GameAddedToListEvent.eventName);
      expect(emitted).toBeInstanceOf(GameAddedToListEvent);
      expect(emitted.action).toBe('create');
      expect(emitted.subjectId).toBe('gl-1');
      expect(emitted.eventId).toBe('event-1');
      expect(emitted.before).toBeNull();
      expect(emitted.after).toEqual({ id: 'gl-1', attendeeId: 'att-1', collectionId: 'col-1', removedAt: null });
    });

    // The row of a game taken off the list stays, and so does its
    // (attendee, game) key: putting the game back revives it.
    it('addGameToList revives an entry taken off the list, as an update', async () => {
      const removedAt = new Date('2026-10-15T12:00:00Z');
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.findFirst.mockResolvedValue(
        makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1', removedAt }),
      );
      db.eventAttendeeGameList.update.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);

      await service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      expect(db.eventAttendeeGameList.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'gl-1', removedAt: { not: null } }, data: { removedAt: null } }),
      );
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.action).toBe('update');
      expect(emitted.before).toEqual(expect.objectContaining({ id: 'gl-1', removedAt }));
      expect(emitted.after).toEqual(expect.objectContaining({ id: 'gl-1', removedAt: null }));
    });

    // The revive's where is a state guard: no row matched means a concurrent
    // add revived the entry first. A refusal, logged at debug and never at
    // error (#238).
    it('answers a revive that a concurrent add beat with 409, logged at debug and not at error (#238)', async () => {
      const removedAt = new Date('2026-10-15T12:00:00Z');
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.findFirst.mockResolvedValue(
        makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1', removedAt }),
      );
      db.eventAttendeeGameList.update.mockRejectedValue(recordNotFound());

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        new ConflictException(t('errors.attendee.game_already_in_list')),
      );
      expect(debugLog).toHaveBeenCalledWith(
        'Offering collection entry col-1 for attendee att-1: a concurrent add revived it first',
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The route's policy check judges a create by type alone — and `manage`
    // implies `create`, so a manager passes it for any attendee's list while a
    // participant passes it for their own. The service checks the entry it is
    // about to write, carrying the attendee's user and event so both grants
    // can bind.
    it('addGameToList checks the create against the entry it is about to write', async () => {
      db.event.findUnique.mockResolvedValue(eventRow({ householdId: 'hh-1' }));
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);

      await service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
        Action.create,
        ResourceType.EventAttendeeGameList,
        {
          attendeeId: 'att-1',
          attendee: { id: 'att-1', userId: 'user-1', eventId: 'event-1', event: { householdId: 'hh-1' } },
        },
      );
    });

    it('addGameToList refuses an attendee added by name with 400 ATTENDEE_HAS_NO_COLLECTION, and writes nothing (#1210)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-2',
        deletedAt: null,
        productId: null,
      } as GameCollection);

      const attempt = service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      await expect(attempt).rejects.toThrow(
        new CodedHttpException(
          Http.BadRequest,
          'ATTENDEE_HAS_NO_COLLECTION',
          t('errors.attendee.attendee_has_no_collection'),
        ),
      );
      await expect(attempt).rejects.toMatchObject({ code: 'ATTENDEE_HAS_NO_COLLECTION', status: Http.BadRequest });
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    // The attendee comes before the entry's state: someone added by name has
    // no collection, so an entry removed from one is refused for that reason,
    // not as removed (#1210).
    it('addGameToList refuses an attendee added by name offered a removed entry with 400 ATTENDEE_HAS_NO_COLLECTION (#1210)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-2',
        deletedAt: new Date(),
        productId: null,
      } as GameCollection);

      const attempt = service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' });

      await expect(attempt).rejects.toThrow(
        new CodedHttpException(
          Http.BadRequest,
          'ATTENDEE_HAS_NO_COLLECTION',
          t('errors.attendee.attendee_has_no_collection'),
        ),
      );
      await expect(attempt).rejects.toMatchObject({ code: 'ATTENDEE_HAS_NO_COLLECTION', status: Http.BadRequest });
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    it('addGameToList answers 404 for a missing entry before the attendee check (#1210)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue(null);

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('addGameToList refuses before writing when the instance check denies', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        ForbiddenException,
      );
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
    });

    describe('removeGameFromList', () => {
      const removedAt = new Date('2026-10-15T12:00:00Z');

      beforeEach(() => {
        db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
        db.eventAttendeeGameList.findUnique.mockResolvedValue(
          makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1' }),
        );
        db.$queryRaw.mockResolvedValue([{ removedAt: null }] as never);
        db.eventAttendeeGameList.count.mockResolvedValue(1);
        db.eventGameNomination.count.mockResolvedValue(0);
        db.eventGame.count.mockResolvedValue(0);
        db.eventAttendeeGameList.update.mockResolvedValue(
          makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1', removedAt }),
        );
      });

      // Closed nominations still name the entry as their supplier, so it is
      // marked removed rather than deleted.
      it('marks the entry removed, under the delete conditions, instead of deleting it', async () => {
        await service.removeGameFromList('event-1', 'att-1', 'gl-1');

        expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
          ResourceType.EventAttendeeGameList,
          Action.delete,
        );
        expect(db.eventAttendeeGameList.update).toHaveBeenCalledWith({
          where: { id: 'gl-1', removedAt: null, AND: [COND] },
          data: { removedAt: expect.any(Date) },
        });
        expect(db.eventAttendeeGameList.delete).not.toHaveBeenCalled();
      });

      it("counts what the entry supplies after locking the event's row, then the entry", async () => {
        await service.removeGameFromList('event-1', 'att-1', 'gl-1');

        // The event's row comes first (#1065), then the entry's.
        expect(db.$queryRaw).toHaveBeenCalledTimes(2);
        const [[datesLock], [entryLock]] = db.$queryRaw.mock.calls;
        expect(rawQueryText(entryLock)).toMatch(/FROM attendee_game_lists WHERE id = \? FOR UPDATE$/);
        expect(rawQueryText(datesLock)).toMatch(/^SELECT id FROM events WHERE id = \? FOR SHARE$/);
        expect((datesLock as unknown as Prisma.Sql).values).toEqual(['event-1']);
        expect(db.eventGameNomination.count).toHaveBeenCalledWith({
          where: {
            suppliedFromId: 'gl-1',
            status: { in: [NominationStatus.Open, NominationStatus.AwaitingApproval, NominationStatus.Paused] },
          },
        });
        expect(db.eventGame.count).toHaveBeenCalledWith({
          where: { suppliedById: 'gl-1', ...lineupStillAhead(expect.any(Date)) },
        });
        expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
          db.eventGameNomination.count.mock.invocationCallOrder[0],
        );
        expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(db.eventGame.count.mock.invocationCallOrder[0]);
      });

      // An attendee acting alone does not pull a game from the lineup the
      // host built, or from a nomination still awaiting an outcome.
      it.each([
        ['a nomination awaiting an outcome', 1, 0],
        ['a game in the lineup', 0, 1],
      ])('answers 409 while the entry supplies %s, and writes nothing', async (_what, nominations, scheduled) => {
        db.eventGameNomination.count.mockResolvedValue(nominations);
        db.eventGame.count.mockResolvedValue(scheduled);

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toThrow(ConflictException);
        expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // The 409 names what the entry supplies, so it goes only to a caller who
      // could have taken the game off.
      it('answers 403 to a caller who may not take it off, before saying what it supplies', async () => {
        db.eventAttendeeGameList.count.mockResolvedValue(0);
        db.eventGameNomination.count.mockResolvedValue(1);

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toThrow(ForbiddenException);
        expect(db.eventAttendeeGameList.count).toHaveBeenCalledWith({ where: { id: 'gl-1', AND: [COND] } });
        expect(db.eventGameNomination.count).not.toHaveBeenCalled();
        expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      });

      // The count passed, so a write matching nothing is the delete
      // conditions refusing it: the same 403, logged at debug (#238).
      it('answers 403 when the delete conditions refuse the write, logged at debug (#238)', async () => {
        db.eventAttendeeGameList.update.mockRejectedValue(recordNotFound());

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toThrow(
          new ForbiddenException(t('errors.attendee.forbidden_remove_game')),
        );
        expect(debugLog).toHaveBeenCalledWith(
          'Removing game gl-1 from the offered games of attendee att-1: the scoped write matched no row',
        );
        expect(errorLog).not.toHaveBeenCalled();
      });

      it('answers 404 for an entry already taken off the list', async () => {
        db.eventAttendeeGameList.findUnique.mockResolvedValue(null);

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toThrow(NotFoundException);
        expect(db.eventAttendeeGameList.findUnique).toHaveBeenCalledWith({
          where: { id: 'gl-1', attendeeId: 'att-1', removedAt: null },
        });
      });

      // Another request took it off between the read and the lock.
      it('answers 404 when a concurrent request took the entry off first, and writes nothing', async () => {
        db.$queryRaw.mockResolvedValue([{ removedAt }] as never);

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toThrow(NotFoundException);
        expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      });

      it('emits a GameRemovedFromListEvent as an update of removedAt', async () => {
        await service.removeGameFromList('event-1', 'att-1', 'gl-1');

        const [name, emitted] = emitter.emit.mock.calls[0];
        expect(name).toBe(GameRemovedFromListEvent.eventName);
        expect(emitted).toBeInstanceOf(GameRemovedFromListEvent);
        expect(emitted.action).toBe('update');
        expect(emitted.subjectId).toBe('gl-1');
        expect(emitted.eventId).toBe('event-1');
        expect(emitted.before).toEqual({ id: 'gl-1', attendeeId: 'att-1', collectionId: 'col-1', removedAt: null });
        expect(emitted.after).toEqual({ id: 'gl-1', attendeeId: 'att-1', collectionId: 'col-1', removedAt });
      });
    });
  });
  // #404's sixth site: the attendee routes' embed was an include, so it reached
  // anyone who could read attendees, whatever their read on offered games.
  // It's now a read of its own under the offered-games read ceiling, in the
  // offered-game shape.
  describe("the attendee routes' offered games (#404, #1187)", () => {
    const withGames = (id: string, gameListIds: string[]) =>
      db.eventAttendeeGameList.findMany.mockResolvedValue(
        gameListIds.map((gameListId) => makeOfferedGameEntry(gameListId, 'game-1', id)) as never,
      );

    it("attaches the attendee list's games from their own read under the offered-games read ceiling (#404)", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([
        attendeeRow({ id: 'att-1' }),
        attendeeRow({ id: 'att-2', userId: 'user-2' }),
      ]);
      withGames('att-1', ['gl-1']);

      const page = await service.getAttendees('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ include: ATTENDEE_USER_AND_ROLE_INCLUDE }),
      );
      expect(forAttendees).toHaveBeenCalledWith(['att-1', 'att-2'], expect.any(Date));
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendeeGameList, Action.read, {
        attendeeId: { in: ['att-1', 'att-2'] },
        removedAt: null,
        collection: { is: { deletedAt: null, productId: null } },
      });
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith({
        where: {
          attendeeId: { in: ['att-1', 'att-2'] },
          removedAt: null,
          collection: { is: { deletedAt: null, productId: null } },
          AND: [COND],
        },
        select: OFFERED_GAME_SELECT,
        orderBy: OFFERED_GAME_ORDER,
      });
      expect(page.rows.map((row) => row.availableGames.map((game) => game.id))).toEqual([['gl-1'], []]);
    });

    it("attaches one attendee's games to getAttendee", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue(attendeeRow());
      withGames('att-1', ['gl-1', 'gl-2']);

      const attendee = await service.getAttendee('event-1', 'att-1');

      expect(db.eventAttendee.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ include: ATTENDEE_USER_AND_ROLE_INCLUDE }),
      );
      expect(forAttendees).toHaveBeenCalledWith(['att-1'], expect.any(Date));
      expect(attendee.availableGames.map((game) => game.id)).toEqual(['gl-1', 'gl-2']);
    });

    it("attaches the answered attendee's games to updateStatus, after the write commits", async () => {
      const order: string[] = [];
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      lockedStatus(EventParticipationStatus.Invited);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));
      db.$transaction.mockImplementation((async (callback: (tx: MockDatabaseService) => Promise<unknown>) => {
        const result = await callback(db);
        order.push('commit');
        return result;
      }) as never);
      forAttendees.mockImplementation(async () => {
        order.push('attach');
        return new Map([['att-1', []]]);
      });

      const updated = await service.updateStatus('event-1', 'att-1', { status: 'Attending' } as never);

      expect(db.eventAttendee.update).toHaveBeenCalledWith(
        expect.objectContaining({ include: ATTENDEE_USER_AND_ROLE_INCLUDE }),
      );
      expect(order).toEqual(['commit', 'attach']);
      expect(updated.availableGames).toEqual([]);
    });

    it("attaches the added attendee's games to addAttendee", async () => {
      abilityService.getActingUserId.mockReturnValue('user-actor');
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-actor' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(
        makeEventAttendee({ id: 'att-new', eventId: 'event-1', userId: null, guestName: 'Pat' }),
      );

      const added = await service.addAttendee('event-1', { guestName: 'Pat' });

      expect(db.eventAttendee.create).toHaveBeenCalledWith(
        expect.objectContaining({ include: ATTENDEE_USER_AND_ROLE_INCLUDE }),
      );
      expect(forAttendees).toHaveBeenCalledWith(['att-new'], expect.any(Date));
      expect(added.availableGames).toEqual([]);
    });

    it("attaches the removed attendee's games to removeAttendee's answer", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.eventAttendee.update.mockResolvedValue({ id: 'att-1' } as EventAttendee);
      db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow({ removedAt: new Date() }));
      lockedAttendee({ removedAt: null });
      withGames('att-1', ['gl-1']);

      const removed = await service.removeAttendee('event-1', 'att-1');

      expect(db.eventAttendee.findUniqueOrThrow).toHaveBeenCalledWith(
        expect.objectContaining({ include: ATTENDEE_USER_AND_ROLE_INCLUDE }),
      );
      expect(removed.availableGames.map((game) => game.id)).toEqual(['gl-1']);
    });

    // The games are read after the write commits. A failure there is the
    // read's: mapped as the write's, a unique-key or no-row error would
    // answer 409 or 403 for a write that went through.
    it('answers a failure of the games read after a committed write as itself, not as a refused write (#1187)', async () => {
      const unique = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      });
      const noRow = new Prisma.PrismaClientKnownRequestError('No record was found', {
        code: 'P2025',
        clientVersion: 'test',
      });

      abilityService.getActingUserId.mockReturnValue('user-actor');
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-actor' } as EventAttendee);
      db.eventAttendee.create.mockResolvedValue(makeEventAttendee({ id: 'att-new', eventId: 'event-1' }));
      forAttendees.mockRejectedValueOnce(unique);
      await expect(service.addAttendee('event-1', { guestName: 'Pat' })).rejects.toBe(unique);
      expect(db.eventAttendee.create).toHaveBeenCalledTimes(1);

      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.eventAttendee.update.mockResolvedValue(attendeeRow());
      db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow({ removedAt: new Date() }));
      lockedAttendee({ removedAt: null });
      forAttendees.mockRejectedValueOnce(noRow);
      await expect(service.removeAttendee('event-1', 'att-1')).rejects.toBe(noRow);

      lockedStatus(EventParticipationStatus.Invited);
      forAttendees.mockRejectedValueOnce(noRow);
      await expect(service.updateStatus('event-1', 'att-1', { status: 'Attending' } as never)).rejects.toBe(noRow);

      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);
      db.gameExpansion.findMany.mockRejectedValueOnce(unique);
      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toBe(unique);
      expect(emitter.emit).toHaveBeenCalledWith(GameAddedToListEvent.eventName, expect.anything());
    });
  });

  // Each answers the 404 the event's read gives, and writes nothing. The
  // check runs under the event's row lock, so a delete that commits after the
  // first read can't slip between the check and the write (#1065).
  describe('a write on an event deleted since its first read, or whose household was (#1065)', () => {
    const isEventShare = (query: unknown) =>
      /^SELECT id FROM events WHERE id = \? FOR SHARE$/.test(rawQueryText(query));

    /**
     * The event reads live until the write has taken its row lock `locks`
     * times, then reads deleted: a delete that committed in between. Every
     * raw query answers as the test arranged it before this call.
     */
    const deletedAtLock = (locks = 1) => {
      const raw = db.$queryRaw.getMockImplementation();
      let taken = 0;
      db.$queryRaw.mockImplementation(((query: unknown) => {
        if (isEventShare(query)) {
          taken += 1;
        }

        return raw ? raw(query as Prisma.Sql) : Promise.resolve([]);
      }) as never);
      db.event.count.mockImplementation((async () => (taken >= locks ? 0 : 1)) as never);
    };

    /** The event's share lock came before every other raw query, and before the liveness read under it. */
    const expectLockedFirst = () => {
      expect(isEventShare(db.$queryRaw.mock.calls[0][0])).toBe(true);
      expect(db.event.count).toHaveBeenLastCalledWith({ where: { id: 'event-1', ...liveEventWhere() } });
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.event.count.mock.invocationCallOrder.at(-1) ?? 0,
      );
    };

    beforeEach(() => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
    });

    it("addAttendee refuses it under the event's row lock (#1065)", async () => {
      deletedAtLock();

      await expect(service.addAttendee('event-1', { guestName: 'Sam' })).rejects.toBeInstanceOf(NotFoundException);

      expectLockedFirst();
      expect(db.eventAttendee.create).not.toHaveBeenCalled();
      expect(db.eventAttendee.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it("removeAttendee refuses it under the event's row lock (#1065)", async () => {
      lockedAttendee({ removedAt: null });
      deletedAtLock();

      await expect(service.removeAttendee('event-1', 'att-1')).rejects.toBeInstanceOf(NotFoundException);

      expectLockedFirst();
      expect(db.eventAttendee.update).not.toHaveBeenCalled();
      expect(db.eventAttendeeRole.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // The event's 404, raised inside the try, is the route's answer (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("updateStatus refuses it under the event's row lock (#1065)", async () => {
      lockedStatus(EventParticipationStatus.Attending);
      deletedAtLock();

      await expect(
        service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.NotAttending }),
      ).rejects.toBeInstanceOf(NotFoundException);

      expectLockedFirst();
      expect(db.eventAttendee.update).not.toHaveBeenCalled();
      expect(db.eventGameNomination.updateManyAndReturn).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("addGameToList refuses it under the event's row lock (#1065)", async () => {
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.findFirst.mockResolvedValue(null);
      deletedAtLock();

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expectLockedFirst();
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("removeGameFromList refuses it under the event's row lock (#1065)", async () => {
      db.eventAttendeeGameList.findUnique.mockResolvedValue(
        makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1' }),
      );
      db.$queryRaw.mockResolvedValue([{ removedAt: null }] as never);
      db.eventAttendeeGameList.count.mockResolvedValue(1);
      deletedAtLock();

      await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).rejects.toBeInstanceOf(NotFoundException);

      expectLockedFirst();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // Each offer is its own transaction, so a delete can land between two of
    // them. The rest of the batch then answers the event's 404, as a request
    // sent after the delete would, not a refusal per item; the offers written
    // before it stay, as they do when any other failure stops the batch.
    it('offerGames fails the whole batch when the event is deleted mid-batch (#1065)', async () => {
      db.gameCollection.findMany.mockResolvedValue([
        { id: 'col-1', userId: 'user-1', deletedAt: null, productId: null, platformGame: { gameId: 'g-1' } },
        { id: 'col-2', userId: 'user-1', deletedAt: null, productId: null, platformGame: { gameId: 'g-2' } },
      ] as never);
      db.eventAttendeeGameList.findMany.mockResolvedValue([]);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);
      deletedAtLock(2);

      await expect(
        service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }, { collectionId: 'col-2' }] }),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(db.eventAttendeeGameList.create).toHaveBeenCalledTimes(1);
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(emitter.emit).toHaveBeenCalledWith(GameAddedToListEvent.eventName, expect.anything());
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  // A cancelled or archived event takes no answers, attendees or offers until
  // the host reopens or unarchives it. Taking back what someone brought to it
  // still goes through (#956).
  describe('a write on a cancelled or archived event (#956)', () => {
    const AT = new Date('2026-06-01T12:00:00.000Z');

    const STATES = [
      ['cancelled', { cancelledAt: AT }, 'EVENT_CANCELLED'],
      ['archived', { archivedAt: AT }, 'EVENT_ARCHIVED'],
    ] as const;

    const refusal = (code: string) => ({ status: Http.BadRequest, code });

    const expectNothingAnnounced = () => {
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      // The refusal is the route's answer, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    };

    /** An entry in user-1's collection, which they may offer. */
    const collectionEntry = { userId: 'user-1', deletedAt: null, productId: null };

    beforeEach(() => {
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.eventAttendee.update.mockResolvedValue(attendeeRow({ status: EventParticipationStatus.Attending }));
      db.gameCollection.findUnique.mockResolvedValue(collectionEntry as GameCollection);
      db.gameCollection.findMany.mockResolvedValue([
        { id: 'col-1', ...collectionEntry, platformGame: { gameId: 'g-1' } },
      ] as never);
      db.eventAttendeeGameList.findFirst.mockResolvedValue(null);
      db.eventAttendeeGameList.create.mockResolvedValue(makeOfferedGameEntry('gl-1') as never);
      lockedAttendee({ status: EventParticipationStatus.Invited, notes: null, removedAt: null });
    });

    describe.each(STATES)('%s', (_state, stamp, code) => {
      beforeEach(() => {
        db.event.findUnique.mockResolvedValue(eventRow(stamp));
      });

      it('refuses adding an attendee, under the event lock (#956)', async () => {
        await expect(service.addAttendee('event-1', { guestName: 'Pat' })).rejects.toMatchObject(refusal(code));

        expect(rawQueryText(db.$queryRaw.mock.calls[0][0])).toMatch(/FROM events WHERE id = \? FOR SHARE$/);
        expect(db.eventAttendee.create).not.toHaveBeenCalled();
        expectNothingAnnounced();
      });

      // The grant is in the update's where, so the update runs first and the
      // refusal rolls it back: a caller without the grant must not learn the
      // event's state. What follows the update must not run.
      it.each(Object.values(EventParticipationStatus))(
        'refuses an RSVP of %s, before the games it would move (#956)',
        async (status) => {
          let committed = false;
          db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => Promise<unknown>) => {
            const result = await work(db);
            committed = true;

            return result;
          }) as never);

          await expect(service.updateStatus('event-1', 'att-1', { status })).rejects.toMatchObject(refusal(code));

          expect(committed).toBe(false);
          expect(db.eventGameNomination.updateManyAndReturn).not.toHaveBeenCalled();
          expectNothingAnnounced();
        },
      );

      it('refuses an RSVP that changes nothing (#956)', async () => {
        lockedAttendee({ status: EventParticipationStatus.Attending, notes: null, removedAt: null });

        await expect(
          service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending }),
        ).rejects.toMatchObject(refusal(code));
        expectNothingAnnounced();
      });

      it("answers 403, not the event's state, to an RSVP the caller may not send (#956)", async () => {
        db.eventAttendee.update.mockRejectedValue(recordNotFound());

        await expect(
          service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending }),
        ).rejects.toThrow(ForbiddenException);
        expectNothingAnnounced();
      });

      it('refuses an offer, one game or several (#956)', async () => {
        await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toMatchObject(
          refusal(code),
        );
        await expect(
          service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }] }),
        ).rejects.toMatchObject(refusal(code));

        expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
        expectNothingAnnounced();
      });

      // It writes nothing, so it never reaches the check under the lock.
      it('refuses a batch whose games are all offered already (#956)', async () => {
        db.eventAttendeeGameList.findMany.mockResolvedValue([
          { ...makeOfferedGameEntry('gl-1'), collectionId: 'col-1', removedAt: null },
        ] as never);

        await expect(
          service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }] }),
        ).rejects.toMatchObject(refusal(code));
      });

      it("answers 403, not the event's state, to an offer the caller may not make (#956)", async () => {
        abilityService.assertCurrentActorCan.mockImplementation(() => {
          throw new ForbiddenException();
        });

        await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
          ForbiddenException,
        );
      });

      // A cancel or archive that commits after the first check, while the
      // offer waits for the event's row.
      it('refuses an offer when the event changes before its lock (#956)', async () => {
        db.event.findUnique.mockImplementation((async () =>
          eventRow(db.$queryRaw.mock.calls.length > 0 ? stamp : {})) as never);

        await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toMatchObject(
          refusal(code),
        );

        expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
        expectNothingAnnounced();
      });

      it('still removes an attendee (#956)', async () => {
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow({ removedAt: AT }));

        await expect(service.removeAttendee('event-1', 'att-1')).resolves.toMatchObject({ id: 'att-1' });
        expect(emitter.emit).toHaveBeenCalledWith(AttendeeRemovedEvent.eventName, expect.anything());
      });

      it('still takes an offered game back (#956)', async () => {
        const entry = makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1' });
        db.eventAttendeeGameList.findUnique.mockResolvedValue(entry);
        db.$queryRaw.mockResolvedValue([{ removedAt: null }] as never);
        db.eventAttendeeGameList.count.mockResolvedValue(1);
        db.eventGameNomination.count.mockResolvedValue(0);
        db.eventGame.count.mockResolvedValue(0);
        db.eventAttendeeGameList.update.mockResolvedValue({ ...entry, removedAt: AT });

        await expect(service.removeGameFromList('event-1', 'att-1', 'gl-1')).resolves.toMatchObject({ id: 'gl-1' });
        expect(emitter.emit).toHaveBeenCalledWith(GameRemovedFromListEvent.eventName, expect.anything());
      });
    });

    // A role is the host's upkeep: a cancelled event takes it, an archived one
    // doesn't.
    describe("changing an attendee's role", () => {
      const change = () => service.changeRole('event-1', 'att-1', { role: SystemRole.EventOrganizer });

      const standingOn = (event: { archivedAt: Date | null }, role: SystemRole = SystemRole.EventParticipant) =>
        db.eventAttendee.findUniqueOrThrow.mockResolvedValueOnce({
          role: { role: { name: role } },
          event: { householdId: null, ...event },
        } as never);

      it('goes through on a cancelled event (#956)', async () => {
        db.event.findUnique.mockResolvedValue(eventRow({ cancelledAt: AT }));
        standingOn({ archivedAt: null });
        db.eventAttendee.findUniqueOrThrow.mockResolvedValue(attendeeRow());
        db.eventAttendee.findUnique.mockResolvedValue({
          ...attendeeRow(),
          role: { role: { name: SystemRole.EventOrganizer, permissions: [] } },
          event: { cancelledAt: AT, archivedAt: null, policy: null },
          chatState: null,
        } as never);

        await expect(change()).resolves.toMatchObject({ id: 'att-1' });
        expect(db.eventAttendeeRole.upsert).toHaveBeenCalled();
      });

      // The host's row answers for the archive too, not for the fixed role.
      it.each([SystemRole.EventParticipant, SystemRole.EventOrganizer, SystemRole.EventHost])(
        'is refused on an archived event, from %s (#956)',
        async (held) => {
          standingOn({ archivedAt: AT }, held);

          await expect(change()).rejects.toMatchObject(refusal('EVENT_ARCHIVED'));
          expect(db.eventAttendeeRole.upsert).not.toHaveBeenCalled();
          expectNothingAnnounced();
        },
      );

      it('answers 403 on an archived event to a caller who may not make it (#956)', async () => {
        standingOn({ archivedAt: AT });
        abilityService.currentActorCan.mockReturnValue(false);

        await expect(change()).rejects.toThrow(ForbiddenException);
      });
    });
  });

  // #1188: each id is judged as the single add judges one, a bad id loses
  // nothing else, and the answer says what happened to each.
  describe('offerGames (#1188)', () => {
    const removedAt = new Date('2026-10-15T12:00:00Z');

    /** A collection entry as the batch reads it: its owner, tombstone and game. */
    const owned = (
      id: string,
      gameId: string,
      overrides: { deletedAt?: Date | null; productId?: string | null; userId?: string } = {},
      platformId = 'plat-tabletop',
      contentType: ContentType | null = null,
    ) => ({
      id,
      userId: 'user-1',
      deletedAt: null,
      productId: null as string | null,
      platformGame: { gameId, platformId, contentType, game: { contentType: ContentType.Expansion } },
      ...overrides,
    });

    /** An entry the attendee already offers, as the batch reads it: in the offered shape, with its key and tombstone. */
    const listed = (collectionId: string, gameListId: string, entryRemovedAt: Date | null = null) => ({
      ...makeOfferedGameEntry(gameListId),
      collectionId,
      removedAt: entryRemovedAt,
    });

    /**
     * The database the batch reads: `collections` by id, the attendee's
     * `entries` by collection id, and the expansion `links`, each read
     * filtered by its where as Postgres would. Creates and revives answer
     * an offered entry named after the collection entry.
     */
    const arrange = ({
      collections = [],
      entries = [],
      links = [],
    }: {
      collections?: ReturnType<typeof owned>[];
      entries?: ReturnType<typeof listed>[];
      links?: { baseGameId: string; expansionGameId: string }[];
    }) => {
      db.event.findUnique.mockResolvedValue(eventRow({ householdId: 'hh-1' }));
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findMany.mockImplementation((async (args: { where: { id: { in: string[] } } }) =>
        collections.filter(({ id }) => args.where.id.in.includes(id))) as never);
      db.eventAttendeeGameList.findMany.mockImplementation((async (args: {
        where: { collectionId: { in: string[] } };
      }) => entries.filter(({ collectionId }) => args.where.collectionId.in.includes(collectionId))) as never);
      db.gameExpansion.findMany.mockImplementation((async (args: {
        where: { baseGameId?: { in: string[] }; expansionGameId: { in: string[] } };
      }) =>
        args.where.baseGameId
          ? links.filter(
              ({ baseGameId, expansionGameId }) =>
                args.where.baseGameId?.in.includes(baseGameId) &&
                args.where.expansionGameId.in.includes(expansionGameId),
            )
          : []) as never);
      db.eventAttendeeGameList.create.mockImplementation((async (args: {
        data: { collection: { connect: { id: string } } };
      }) => makeOfferedGameEntry(`gl-${args.data.collection.connect.id}`)) as never);
      db.eventAttendeeGameList.update.mockImplementation((async (args: { where: { id: string } }) =>
        makeOfferedGameEntry(args.where.id)) as never);
    };

    const outcomes = (results: { collectionId: string; outcome: string; reason?: string }[]) =>
      results.map(({ collectionId, outcome, reason }) => [collectionId, reason ?? outcome]);

    it('refuses every id for an attendee added by name as attendeeHasNoCollection, a missing id as notFound (#1210)', async () => {
      arrange({ collections: [owned('col-1', 'game-1', { userId: 'user-2' })] });
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-1' }, { collectionId: 'col-missing' }],
      });

      expect(results).toMatchObject([
        { outcome: 'refused', reason: 'attendeeHasNoCollection' },
        { outcome: 'refused', reason: 'notFound' },
      ]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    it('refuses an id already on the list of an attendee added by name (#1210)', async () => {
      arrange({
        collections: [owned('col-1', 'game-1', { userId: 'user-2' })],
        entries: [listed('col-1', 'gl-1')],
      });
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);

      const results = await service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }] });

      expect(results).toMatchObject([{ outcome: 'refused', reason: 'attendeeHasNoCollection' }]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
    });

    it('refuses a removed entry, listed or not, for an attendee added by name as attendeeHasNoCollection (#1210)', async () => {
      arrange({
        collections: [
          owned('col-1', 'game-1', { userId: 'user-2', deletedAt: new Date() }),
          owned('col-2', 'game-2', { userId: 'user-2', deletedAt: new Date() }),
        ],
        entries: [listed('col-2', 'gl-2')],
      });
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-1' }, { collectionId: 'col-2' }],
      });

      expect(results).toMatchObject([
        { outcome: 'refused', reason: 'attendeeHasNoCollection' },
        { outcome: 'refused', reason: 'attendeeHasNoCollection' },
      ]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    // The game is refused because the attendee has no collection, so its
    // expansions are refused for that too, not because their game was (#1210).
    it('refuses the expansions of an attendee added by name as attendeeHasNoCollection, not baseRefused (#1210)', async () => {
      arrange({
        collections: [
          owned('col-base', 'game-base', { userId: 'user-2' }),
          owned('col-exp', 'game-exp', { userId: 'user-2' }),
        ],
        links: [{ baseGameId: 'game-base', expansionGameId: 'game-exp' }],
      });
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-exp', 'col-missing'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'attendeeHasNoCollection'],
        ['col-exp', 'attendeeHasNoCollection'],
        ['col-missing', 'notFound'],
      ]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    // A game id that names no entry is notFound, but an attendee added by name
    // still has no collection, so each expansion is judged on its own, not
    // refused as baseRefused (#1210).
    it('judges the expansions of an attendee added by name on their own when the game names no entry (#1210)', async () => {
      arrange({ collections: [owned('col-exp', 'game-exp', { userId: 'user-2' })] });
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: null } as EventAttendee);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-missing-base', expansionCollectionIds: ['col-exp', 'col-missing-exp'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-missing-base', 'notFound'],
        ['col-exp', 'attendeeHasNoCollection'],
        ['col-missing-exp', 'notFound'],
      ]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    it('judges every id with two reads, not one per id', async () => {
      arrange({
        collections: [owned('col-base', 'game-base'), owned('col-exp', 'game-exp'), owned('col-other', 'game-other')],
        links: [{ baseGameId: 'game-base', expansionGameId: 'game-exp' }],
      });

      await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-exp'] }, { collectionId: 'col-other' }],
      });

      expect(db.gameCollection.findMany).toHaveBeenCalledTimes(1);
      expect(db.gameCollection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ['col-base', 'col-exp', 'col-other'] } } }),
      );
      expect(db.gameCollection.findUnique).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { attendeeId: 'att-1', collectionId: { in: ['col-base', 'col-exp', 'col-other'] } },
        }),
      );
      const linkReads = db.gameExpansion.findMany.mock.calls.filter(([args]) => 'baseGameId' in (args?.where ?? {}));
      expect(linkReads).toEqual([
        [
          {
            where: { baseGameId: { in: ['game-base'] }, expansionGameId: { in: ['game-exp'] } },
            select: { baseGameId: true, expansionGameId: true },
          },
        ],
      ]);
    });

    it('adds new entries and revives taken-back ones, one GameAddedToListEvent each', async () => {
      arrange({
        collections: [owned('col-new', 'game-1'), owned('col-old', 'game-2')],
        entries: [listed('col-old', 'gl-old', removedAt)],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-new' }, { collectionId: 'col-old' }],
      });

      expect(outcomes(results)).toEqual([
        ['col-new', 'added'],
        ['col-old', 'added'],
      ]);
      expect(db.eventAttendeeGameList.create).toHaveBeenCalledWith({
        data: { attendee: { connect: { id: 'att-1' } }, collection: { connect: { id: 'col-new' } } },
        select: OFFERED_GAME_SELECT,
      });
      expect(db.eventAttendeeGameList.update).toHaveBeenCalledWith({
        where: { id: 'gl-old', removedAt: { not: null } },
        data: { removedAt: null },
        select: OFFERED_GAME_SELECT,
      });

      const emitted = emitter.emit.mock.calls.filter(([name]) => name === GameAddedToListEvent.eventName);
      expect(emitted.map(([, event]) => [event.action, event.before, event.after])).toEqual([
        ['create', null, { id: 'gl-col-new', attendeeId: 'att-1', collectionId: 'col-new', removedAt: null }],
        [
          'update',
          { id: 'gl-old', attendeeId: 'att-1', collectionId: 'col-old', removedAt },
          { id: 'gl-old', attendeeId: 'att-1', collectionId: 'col-old', removedAt: null },
        ],
      ]);
      expect(results.map((result) => (result.outcome === 'refused' ? null : result.entry.id))).toEqual([
        'gl-col-new',
        'gl-old',
      ]);
      expect(results[0]).toEqual(
        expect.objectContaining({ entry: expect.objectContaining({ supplies: { nominations: 0, lineup: 0 } }) }),
      );
    });

    // An entry already offered isn't a failure, and was added by
    // someone before: nothing is written and nothing is emitted.
    it('answers an entry already offered as alreadyOffered, with its entry, and emits nothing (#1188)', async () => {
      arrange({
        collections: [owned('col-on', 'game-1'), owned('col-raced', 'game-2')],
        entries: [listed('col-on', 'gl-on')],
      });
      // A concurrent add wins the (attendee, collection) key between the read
      // and the write.
      db.eventAttendeeGameList.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );
      db.eventAttendeeGameList.findFirst.mockResolvedValue(makeOfferedGameEntry('gl-raced') as never);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-on' }, { collectionId: 'col-raced' }],
      });

      expect(outcomes(results)).toEqual([
        ['col-on', 'alreadyOffered'],
        ['col-raced', 'alreadyOffered'],
      ]);
      expect(results.map((result) => (result.outcome === 'refused' ? null : result.entry.id))).toEqual([
        'gl-on',
        'gl-raced',
      ]);
      expect(results[0]).not.toHaveProperty('entry.removedAt');
      expect(results[0]).not.toHaveProperty('entry.collectionId');
      expect(db.eventAttendeeGameList.findFirst).toHaveBeenCalledWith({
        where: { attendeeId: 'att-1', collectionId: 'col-raced', removedAt: null },
        select: OFFERED_GAME_SELECT,
      });
      expect(emitter.emit).not.toHaveBeenCalledWith(GameAddedToListEvent.eventName, expect.anything());
    });

    // A bad id loses nothing else: an entry deleted between the check and
    // its write fails the write's connect, and is refused as missing rather
    // than failing the request after the others were written.
    it('refuses an entry that vanishes before its write as notFound, logged at debug, and still adds the rest (#1188, #238)', async () => {
      arrange({ collections: [owned('col-gone', 'game-1'), owned('col-ok', 'game-2')] });
      db.eventAttendeeGameList.create.mockImplementation((async (args: {
        data: { collection: { connect: { id: string } } };
      }) => {
        if (args.data.collection.connect.id === 'col-gone') {
          throw new Prisma.PrismaClientKnownRequestError('No record was found for a connect.', {
            code: 'P2025',
            clientVersion: 'test',
          });
        }

        return makeOfferedGameEntry(`gl-${args.data.collection.connect.id}`);
      }) as never);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-gone' }, { collectionId: 'col-ok' }],
      });

      expect(outcomes(results)).toEqual([
        ['col-gone', OfferRefusal.NotFound],
        ['col-ok', 'added'],
      ]);
      expect(results[0]).toEqual(
        expect.objectContaining({
          message: t('errors.attendee.game_collection_entry_not_found', { collectionId: 'col-gone' }),
        }),
      );
      expect(debugLog).toHaveBeenCalledWith(
        'Offering collection entry col-gone for attendee att-1: the collection entry was deleted since the check',
      );
      expect(errorLog).not.toHaveBeenCalled();
      expect(emitter.emit.mock.calls.filter(([name]) => name === GameAddedToListEvent.eventName)).toHaveLength(1);
    });

    // A game's entry can vanish between the judgement and its write: deleting
    // the game cascades to its collection entries, and an expansion's entry,
    // another game's, survives. The game is then refused, so the expansions
    // asked for with it are too, as at judging; one already offered stays so.
    it('refuses the expansions of a game whose entry vanishes before its write as baseRefused (#1188)', async () => {
      arrange({
        collections: [
          owned('col-base', 'game-base'),
          owned('col-exp', 'game-exp'),
          owned('col-on', 'game-on'),
          owned('col-other', 'game-other'),
        ],
        entries: [listed('col-on', 'gl-on')],
        links: [
          { baseGameId: 'game-base', expansionGameId: 'game-exp' },
          { baseGameId: 'game-base', expansionGameId: 'game-on' },
        ],
      });
      db.eventAttendeeGameList.create.mockImplementation((async (args: {
        data: { collection: { connect: { id: string } } };
      }) => {
        if (args.data.collection.connect.id === 'col-base') {
          throw new Prisma.PrismaClientKnownRequestError('No record was found for a connect.', {
            code: 'P2025',
            clientVersion: 'test',
          });
        }

        return makeOfferedGameEntry(`gl-${args.data.collection.connect.id}`);
      }) as never);

      const results = await service.offerGames('event-1', 'att-1', {
        items: [
          { collectionId: 'col-base', expansionCollectionIds: ['col-exp', 'col-on'] },
          { collectionId: 'col-other' },
        ],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', OfferRefusal.NotFound],
        ['col-exp', OfferRefusal.BaseRefused],
        ['col-on', 'alreadyOffered'],
        ['col-other', 'added'],
      ]);
      expect(results[1]).toEqual(expect.objectContaining({ message: t('errors.attendee.base_refused') }));
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ collection: { connect: { id: 'col-exp' } } }) }),
      );
    });

    // A refused game's expansions answer baseRefused whenever the game is
    // refused, so an expansion with a reason of its own answers the same
    // whether its game failed at judging or at its write.
    it('refuses as baseRefused an expansion with a reason of its own when its game is refused at its write (#1188)', async () => {
      arrange({
        collections: [owned('col-base', 'game-base'), owned('col-loose', 'game-loose')],
        links: [],
      });
      db.eventAttendeeGameList.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for a connect.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-loose'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', OfferRefusal.NotFound],
        ['col-loose', OfferRefusal.BaseRefused],
      ]);
    });

    it('refuses each bad id with its reason and a translated message, and still adds the rest', async () => {
      arrange({
        collections: [
          owned('col-stranger', 'game-1', { userId: 'user-9' }),
          owned('col-gone', 'game-2', { deletedAt: removedAt }),
          owned('col-ok', 'game-3'),
        ],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [
          { collectionId: 'col-missing' },
          { collectionId: 'col-stranger' },
          { collectionId: 'col-gone' },
          { collectionId: 'col-ok' },
        ],
      });

      expect(results.slice(0, 3)).toEqual([
        {
          collectionId: 'col-missing',
          outcome: 'refused',
          reason: OfferRefusal.NotFound,
          message: t('errors.attendee.game_collection_entry_not_found', { collectionId: 'col-missing' }),
        },
        {
          collectionId: 'col-stranger',
          outcome: 'refused',
          reason: OfferRefusal.NotInAttendeesCollection,
          message: t('errors.attendee.game_from_other_collection'),
        },
        {
          collectionId: 'col-gone',
          outcome: 'refused',
          reason: OfferRefusal.RemovedFromCollection,
          message: t('errors.attendee.game_removed_from_collection'),
        },
      ]);
      expect(outcomes(results)[3]).toEqual(['col-ok', 'added']);
      expect(db.eventAttendeeGameList.create).toHaveBeenCalledTimes(1);
    });

    // Judged last, so a stranger's entry, or one no longer owned, is refused
    // for that and never said to be a product (#1573).
    it('refuses a product as productNotOfferable, once it is the attendee’s and still owned (#1573)', async () => {
      const product = (id: string, overrides: { deletedAt?: Date; userId?: string } = {}) => ({
        ...owned(id, 'unused', { ...overrides, productId: 'p-1' }),
        platformGame: null,
      });
      arrange({
        collections: [
          product('col-product'),
          product('col-stranger', { userId: 'user-9' }),
          product('col-gone', { deletedAt: removedAt }),
          owned('col-expansion', 'game-expansion'),
          owned('col-game', 'game-1'),
          product('col-accessory'),
        ] as never,
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [
          { collectionId: 'col-product', expansionCollectionIds: ['col-expansion'] },
          { collectionId: 'col-stranger' },
          { collectionId: 'col-gone' },
          { collectionId: 'col-game', expansionCollectionIds: ['col-accessory'] },
        ],
      });

      expect(outcomes(results)).toEqual([
        ['col-product', 'productNotOfferable'],
        ['col-expansion', 'baseRefused'],
        ['col-stranger', 'notInAttendeesCollection'],
        ['col-gone', 'removedFromCollection'],
        ['col-game', 'added'],
        ['col-accessory', 'productNotOfferable'],
      ]);
      expect(results[0]).toMatchObject({ message: t('errors.attendee.product_not_offerable') });
      expect(db.eventAttendeeGameList.create).toHaveBeenCalledTimes(1);
    });

    it('answers the single add of a product with 400 PRODUCT_NOT_OFFERABLE, and writes nothing (#1573)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: 'p-1',
      } as GameCollection);

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toMatchObject({
        status: 400,
        code: 'PRODUCT_NOT_OFFERABLE',
      });
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
    });

    // The link's direction says which game is the base, as base games are
    // read on a row (#1069).
    it("refuses an expansion not linked to its item's game, or linked the other way round", async () => {
      arrange({
        collections: [
          owned('col-base', 'game-base'),
          owned('col-exp', 'game-exp'),
          owned('col-unlinked', 'game-x'),
          owned('col-reverse', 'game-rev'),
        ],
        links: [
          { baseGameId: 'game-base', expansionGameId: 'game-exp' },
          { baseGameId: 'game-rev', expansionGameId: 'game-base' },
        ],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-unlinked', 'col-exp', 'col-reverse'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'added'],
        ['col-unlinked', OfferRefusal.NotAnExpansionOfBase],
        ['col-exp', 'added'],
        ['col-reverse', OfferRefusal.NotAnExpansionOfBase],
      ]);
      expect(results[1]).toEqual(expect.objectContaining({ message: t('errors.attendee.not_an_expansion_of_base') }));
    });

    // A game's add-on link says which games go together; a platform game's
    // entry is one platform's copy, so the two entries must share one (#1391).
    it('refuses a linked expansion whose entry is on another platform from its game as differentPlatform (#1391)', async () => {
      arrange({
        collections: [owned('col-base', 'game-base'), owned('col-exp', 'game-exp', {}, 'plat-pc')],
        links: [{ baseGameId: 'game-base', expansionGameId: 'game-exp' }],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-exp'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'added'],
        ['col-exp', OfferRefusal.DifferentPlatform],
      ]);
      expect(results[1]).toEqual(expect.objectContaining({ message: t('errors.attendee.different_platform') }));
    });

    it("accepts a linked expansion whose entry is on its game's platform (#1391)", async () => {
      arrange({
        collections: [owned('col-base', 'game-base', {}, 'plat-pc'), owned('col-exp', 'game-exp', {}, 'plat-pc')],
        links: [{ baseGameId: 'game-base', expansionGameId: 'game-exp' }],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-exp'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'added'],
        ['col-exp', 'added'],
      ]);
    });

    // The offered-games filters count an entry whose platform game is a base
    // game as one, so it can't also be offered as an expansion (#1391).
    it('refuses a linked expansion whose platform game is a base game on its platform as notAnExpansionOfBase (#1391)', async () => {
      arrange({
        collections: [
          owned('col-base', 'game-base', {}, 'plat-pc'),
          owned('col-exp', 'game-exp', {}, 'plat-pc', ContentType.BaseGame),
          owned('col-dlc', 'game-dlc', {}, 'plat-pc', ContentType.DLC),
        ],
        links: [
          { baseGameId: 'game-base', expansionGameId: 'game-exp' },
          { baseGameId: 'game-base', expansionGameId: 'game-dlc' },
        ],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-exp', 'col-dlc'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'added'],
        ['col-exp', OfferRefusal.NotAnExpansionOfBase],
        ['col-dlc', 'added'],
      ]);
    });

    it('refuses an unlinked expansion on another platform as notAnExpansionOfBase, not differentPlatform (#1391)', async () => {
      arrange({
        collections: [owned('col-base', 'game-base'), owned('col-x', 'game-x', {}, 'plat-pc')],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-base', expansionCollectionIds: ['col-x'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-base', 'added'],
        ['col-x', OfferRefusal.NotAnExpansionOfBase],
      ]);
    });

    it('refuses the expansions of a refused game as baseRefused, and lets those of an already-offered game through', async () => {
      arrange({
        collections: [
          owned('col-stranger', 'game-1', { userId: 'user-9' }),
          owned('col-e1', 'game-e1'),
          owned('col-on', 'game-2'),
          owned('col-e2', 'game-e2'),
        ],
        entries: [listed('col-on', 'gl-on')],
        links: [
          { baseGameId: 'game-1', expansionGameId: 'game-e1' },
          { baseGameId: 'game-2', expansionGameId: 'game-e2' },
        ],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [
          { collectionId: 'col-stranger', expansionCollectionIds: ['col-e1'] },
          { collectionId: 'col-on', expansionCollectionIds: ['col-e2'] },
        ],
      });

      expect(outcomes(results)).toEqual([
        ['col-stranger', OfferRefusal.NotInAttendeesCollection],
        ['col-e1', OfferRefusal.BaseRefused],
        ['col-on', 'alreadyOffered'],
        ['col-e2', 'added'],
      ]);
      expect(results[1]).toEqual(expect.objectContaining({ message: t('errors.attendee.base_refused') }));
    });

    // An entry removed from its collection keeps its offer row (it was not
    // taken back), but no read shows it; judging it first refuses it, so the
    // batch doesn't answer alreadyOffered for an offer nobody can see (#1221).
    it('offerGames refuses an entry removed from the collection as removedFromCollection even while it is still offered (#1221)', async () => {
      arrange({
        collections: [owned('col-on', 'game-1', { deletedAt: removedAt }), owned('col-exp', 'game-exp')],
        entries: [listed('col-on', 'gl-on')],
        links: [{ baseGameId: 'game-1', expansionGameId: 'game-exp' }],
      });

      const results = await service.offerGames('event-1', 'att-1', {
        items: [{ collectionId: 'col-on', expansionCollectionIds: ['col-exp'] }],
      });

      expect(outcomes(results)).toEqual([
        ['col-on', 'removedFromCollection'],
        ['col-exp', 'baseRefused'],
      ]);
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.update).not.toHaveBeenCalled();
    });

    // The batch refuses this id as notFound; the single add answered 500.
    // A refusal, logged at debug and never at error (#238).
    it("answers the single add's create that finds no collection entry to connect with 404, as the batch does (#1188, #238)", async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for a connect.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        new NotFoundException(t('errors.attendee.game_collection_entry_not_found', { collectionId: 'col-1' })),
      );
      expect(debugLog).toHaveBeenCalledWith(
        'Offering collection entry col-1 for attendee att-1: the collection entry was deleted since the check',
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("checks create on the attendee's offered games once, as the single add does (#1188)", async () => {
      arrange({ collections: [owned('col-1', 'game-1'), owned('col-2', 'game-2')] });

      await service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }, { collectionId: 'col-2' }] });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledTimes(1);
      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
        Action.create,
        ResourceType.EventAttendeeGameList,
        {
          attendeeId: 'att-1',
          attendee: { id: 'att-1', userId: 'user-1', eventId: 'event-1', event: { householdId: 'hh-1' } },
        },
      );
    });

    it('refuses before reading or writing when the instance check denies', async () => {
      arrange({ collections: [owned('col-1', 'game-1')] });
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }] })).rejects.toThrow(
        ForbiddenException,
      );
      expect(db.gameCollection.findMany).not.toHaveBeenCalled();
      expect(db.eventAttendeeGameList.create).not.toHaveBeenCalled();
    });

    // The single add maps the shared judgement to the answers it always gave.
    it("keeps the single add's answers unchanged", async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);

      db.gameCollection.findUnique.mockResolvedValue(null);
      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        NotFoundException,
      );
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-9',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        ForbiddenException,
      );
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: removedAt,
        productId: null,
      } as GameCollection);
      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        BadRequestException,
      );
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.eventAttendeeGameList.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );
      await expect(service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' })).rejects.toThrow(
        ConflictException,
      );
      // Each is a refusal the route is specified to give, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  // A refusal is rethrown or mapped before the error log, so only a failure
  // reaches it: logged with its message and stack, and rethrown as it came
  // (#238, #1426).
  describe('an unexpected failure at a write', () => {
    beforeEach(() => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1', userId: 'user-1' } as EventAttendee);
      db.gameCollection.findUnique.mockResolvedValue({
        userId: 'user-1',
        deletedAt: null,
        productId: null,
      } as GameCollection);
      db.gameCollection.findMany.mockResolvedValue([
        { id: 'col-1', userId: 'user-1', deletedAt: null, productId: null, platformGame: { gameId: 'g-1' } },
      ] as never);
      db.eventAttendeeGameList.findFirst.mockResolvedValue(null);
      db.eventAttendeeGameList.findUnique.mockResolvedValue(
        makeEventAttendeeGameList('att-1', 'col-1', { id: 'gl-1' }),
      );
      db.eventAttendeeGameList.count.mockResolvedValue(1);
      db.eventGameNomination.count.mockResolvedValue(0);
      db.eventGame.count.mockResolvedValue(0);
    });

    it.each([
      {
        name: 'removeAttendee',
        fail: (failure: Error) => {
          lockedAttendee({ removedAt: null });
          db.eventAttendee.update.mockRejectedValue(failure);
        },
        run: (service: EventAttendeeService) => service.removeAttendee('event-1', 'att-1'),
        line: 'Error removing attendee att-1 from event event-1: db down',
      },
      {
        name: 'updateStatus',
        fail: (failure: Error) => {
          lockedStatus(EventParticipationStatus.Invited);
          db.eventAttendee.update.mockRejectedValue(failure);
        },
        run: (service: EventAttendeeService) =>
          service.updateStatus('event-1', 'att-1', { status: EventParticipationStatus.Attending }),
        line: 'Error updating status for attendee att-1 in event event-1: db down',
      },
      {
        name: 'addGameToList',
        fail: (failure: Error) => db.eventAttendeeGameList.create.mockRejectedValue(failure),
        run: (service: EventAttendeeService) => service.addGameToList('event-1', 'att-1', { collectionId: 'col-1' }),
        line: 'Error offering collection entry col-1 for attendee att-1: db down',
      },
      {
        name: 'removeGameFromList',
        fail: (failure: Error) => {
          db.$queryRaw.mockResolvedValue([{ removedAt: null }] as never);
          db.eventAttendeeGameList.update.mockRejectedValue(failure);
        },
        run: (service: EventAttendeeService) => service.removeGameFromList('event-1', 'att-1', 'gl-1'),
        line: 'Error removing game gl-1 from the offered games of attendee att-1: db down',
      },
      {
        name: 'offerGames',
        fail: (failure: Error) => db.eventAttendeeGameList.create.mockRejectedValue(failure),
        run: (service: EventAttendeeService) =>
          service.offerGames('event-1', 'att-1', { items: [{ collectionId: 'col-1' }] }),
        line: 'Error offering collection entry col-1 for attendee att-1: db down',
      },
    ])('$name still logs it with its message and stack, and rethrows it unchanged', async ({ fail, run, line }) => {
      const failure = new Error('db down');
      fail(failure);

      await expect(run(service)).rejects.toBe(failure);

      expect(errorLog).toHaveBeenCalledWith(line, failure.stack);
    });

    // Only a client error is a refusal: a 5xx `HttpException` is a server
    // failure, and still gets the error log (#238).
    it('logs a 5xx HttpException as a failure', async () => {
      const failure = new InternalServerErrorException();
      lockedAttendee({ removedAt: null });
      db.eventAttendee.update.mockRejectedValue(failure);

      await expect(service.removeAttendee('event-1', 'att-1')).rejects.toBe(failure);

      expect(errorLog).toHaveBeenCalledWith(
        `Error removing attendee att-1 from event event-1: ${failure.message}`,
        failure.stack,
      );
    });
  });
});
