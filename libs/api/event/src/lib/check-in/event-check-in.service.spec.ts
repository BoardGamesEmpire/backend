import type { EventAttendee, EventCheckIn, EventOccurrence } from '@bge/database';
import { Action, EventParticipationStatus, OccurrenceStatus, Prisma, ResourceType } from '@bge/database';
import { AccountDeletedError, CodedHttpException, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  makeEventAttendee,
  makeEventOccurrence,
  MOCK_ACTING_USER_ID,
  paginationQuery,
  rawQueryText,
} from '@bge/testing';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ATTENDEE_SUMMARY_SELECT } from '../attendee/attendee-summary';
import { OccurrenceEvents } from '../occurrence/constants';
import { OccurrenceLiveChangedEvent } from '../occurrence/events/occurrence.events';
import { CheckInEvents } from './constants';
import { EventCheckInService } from './event-check-in.service';
import { CheckedInEvent, CheckInUndoneEvent } from './events/check-in.events';

const COND = { id: 'sentinel-condition' };
/** The attendee's row, read again under its share (#1748). */
const ATTENDEE_SHARE =
  'SELECT status, removed_at AS "removedAt" FROM event_attendees WHERE id = ? AND event_id = ? FOR SHARE';
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-12T18:00:00.000Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

/** A Confirmed date of event-1 that nobody has opened, starting in an hour and running four, with `overrides`. */
const date = (overrides: Partial<EventOccurrence> = {}) =>
  makeEventOccurrence({
    id: 'occ-1',
    eventId: 'event-1',
    label: 'Saturday',
    status: OccurrenceStatus.Confirmed,
    startDate: at(1),
    endDate: at(5),
    ...overrides,
  });

/** A live date: a host opened it an hour ago, inside its scheduled hours. */
const liveDate = (overrides: Partial<EventOccurrence> = {}) =>
  date({ startDate: at(-1), endDate: at(3), openedAt: at(-1), openedById: 'user-host', ...overrides });

/** The acting user's own attendee row in event-1, attending. */
const ownAttendee = (overrides: Partial<EventAttendee> = {}) =>
  makeEventAttendee({
    id: 'att-self',
    eventId: 'event-1',
    userId: MOCK_ACTING_USER_ID,
    status: EventParticipationStatus.Attending,
    ...overrides,
  });

/** Another user's attendee row in event-1, attending. */
const otherAttendee = (overrides: Partial<EventAttendee> = {}) =>
  makeEventAttendee({
    id: 'att-other',
    eventId: 'event-1',
    userId: 'user-other',
    status: EventParticipationStatus.Attending,
    ...overrides,
  });

/** An attendee without an account, whom a host added by name: an attendee row with no user. */
const guest = (overrides: Partial<EventAttendee> = {}) =>
  makeEventAttendee({ id: 'att-guest', eventId: 'event-1', userId: null, guestName: 'Sam', ...overrides });

/** An attendee as a record that names them serves them. */
const summaryOf = (attendee: EventAttendee) => ({
  id: attendee.id,
  status: attendee.status,
  guestName: attendee.guestName,
  user:
    attendee.userId === null ? null : { id: attendee.userId, username: 'someone', profile: { displayName: 'Someone' } },
});

const checkInRow = (overrides: Partial<EventCheckIn> = {}): EventCheckIn => ({
  id: 'ci-1',
  occurrenceId: 'occ-1',
  attendeeId: 'att-other',
  checkedInAt: at(-1),
  checkedInById: 'user-host',
  ...overrides,
});

describe('EventCheckInService (#1748)', () => {
  let service: EventCheckInService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock };
  let compose: jest.SpyInstance;
  // A refusal the route is specified to give logs nothing at error level, and
  // a failure still does (#238).
  let errorLog: jest.SpyInstance;
  // What happened, in order, across the mocks: each keeps its own call
  // counter, so the order is recorded here.
  let order: string[];
  // The attendees of event-1, and the date as the reads find it.
  let attendees: EventAttendee[];
  let stored: EventOccurrence | null;
  // The check-ins already made to occ-1, by attendee.
  let checkedIn: Map<string, EventCheckIn>;
  // The user accounts there are, as the acting user's row lock finds them.
  let accounts: Set<string>;

  /**
   * A row lock, recorded in order. The attendee's share reads the row again,
   * as `attendees` holds it when the lock is taken.
   */
  const lockRow = (query: unknown) => {
    const text = rawQueryText(query);
    order.push(text);

    if (text.startsWith('SELECT id FROM users')) {
      const [id] = (query as Prisma.Sql).values as string[];
      return accounts.has(id) ? [{ id }] : [];
    }

    if (!text.startsWith('SELECT status, removed_at')) {
      return [];
    }

    const [id, eventId] = (query as Prisma.Sql).values;
    return attendees
      .filter((attendee) => attendee.id === id && attendee.eventId === eventId)
      .map(({ status, removedAt }) => ({ status, removedAt }));
  };

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    abilityService.assertCurrentActorCan.mockImplementation(() => {
      order.push('authority');
    });
    order = [];
    attendees = [ownAttendee(), otherAttendee(), guest()];
    stored = date();
    checkedIn = new Map();
    accounts = new Set([MOCK_ACTING_USER_ID]);
    emitter = { emit: jest.fn(() => order.push('emit')) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        EventCheckInService,
        // The REAL composer, over the mocked ability service, so the reads'
        // where clauses are the merge they actually run.
        ScopeComposer,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(EventCheckInService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    // The callback form runs on the mock as its transaction client, and its
    // commit is when the callback has resolved. The batch form is the list's
    // rows and count.
    db.$transaction.mockImplementation((async (run: unknown) => {
      if (Array.isArray(run)) {
        return Promise.all(run);
      }

      const result = await (run as (tx: MockDatabaseService) => Promise<unknown>)(db);
      order.push('commit');
      return result;
    }) as never);
    db.$queryRaw.mockImplementation((async (query: unknown) => lockRow(query)) as never);
    // The event is live, before the list's read and under the write's lock (#1065).
    db.event.count.mockResolvedValue(1);
    db.systemSetting.findFirst.mockImplementation((async () => {
      order.push('clock');
      return { liveDateAutoEndHours: 12 };
    }) as never);

    // An attendee read by id within an event, or by the acting user's own
    // (event, user) key, as `resolveActingAttendeeId` reads theirs.
    db.eventAttendee.findUnique.mockImplementation((async (args: {
      where: {
        eventId?: string;
        eventId_userId?: { eventId: string; userId: string };
        id?: string;
        removedAt?: null;
      };
    }) => {
      order.push('attendee');
      const { where } = args;
      const own = where.eventId_userId;

      return (
        attendees.find((attendee) =>
          own
            ? attendee.eventId === own.eventId &&
              attendee.userId === own.userId &&
              (!('removedAt' in where) || attendee.removedAt === null)
            : attendee.id === where.id && attendee.eventId === where.eventId,
        ) ?? null
      );
    }) as never);
    // The attendees a record names, read under the attendee read ceiling.
    db.eventAttendee.findMany.mockImplementation((async (args: { where: { id: { in: string[] } } }) => {
      order.push('named');
      return attendees.filter((attendee) => args.where.id.in.includes(attendee.id)).map(summaryOf);
    }) as never);

    db.eventOccurrence.findUnique.mockImplementation((async (args: { where: { eventId: string; id: string } }) => {
      order.push('date');
      return stored !== null && stored.id === args.where.id && stored.eventId === args.where.eventId ? stored : null;
    }) as never);
    // The stamp matches only a Confirmed date nobody has opened, as the
    // database's own check of the write's where would.
    db.eventOccurrence.updateMany.mockImplementation((async (args: {
      data: Partial<EventOccurrence>;
      where: { openedAt?: null; status?: OccurrenceStatus };
    }) => {
      order.push('stamp');

      if (stored === null || stored.openedAt !== null || stored.status !== args.where.status) {
        return { count: 0 };
      }

      stored = { ...stored, ...args.data };
      return { count: 1 };
    }) as never);

    // One check-in per date and attendee: a second is skipped, as the unique
    // key and ON CONFLICT DO NOTHING skip it.
    db.eventCheckIn.createManyAndReturn.mockImplementation((async (args: {
      data: Omit<EventCheckIn, 'id'>[];
      skipDuplicates?: boolean;
    }) => {
      order.push('create');
      const [data] = args.data;

      if (checkedIn.has(data.attendeeId)) {
        return [];
      }

      const row = { id: `ci-${data.attendeeId}`, ...data };
      checkedIn.set(data.attendeeId, row);
      return [row];
    }) as never);
    db.eventCheckIn.findMany.mockResolvedValue([]);
    db.eventCheckIn.count.mockResolvedValue(0);

    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    errorLog.mockRestore();
  });

  const refusalOf = async (run: () => Promise<unknown>) => {
    const rejection: unknown = await run().catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(CodedHttpException);
    return rejection as CodedHttpException;
  };

  /** A coded refusal with `status`, raised with no check-in written, nothing emitted and nothing logged as a failure. */
  const expectRefused = async (run: () => Promise<unknown>, status: number, code: string, fields: object = {}) => {
    const refusal = await refusalOf(run);

    expect(refusal.getStatus()).toBe(status);
    expect(refusal.getResponse()).toMatchObject({ code, ...fields });
    expect(checkedIn.size).toBe(0);
    expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  };

  /** The events emitted, by name. */
  const emitted = (name: string) =>
    emitter.emit.mock.calls.filter(([emittedName]) => emittedName === name).map(([, event]) => event);

  const checkInSelf = () => service.checkIn('event-1', 'occ-1', {});
  const checkInOther = (attendeeId = 'att-other') => service.checkIn('event-1', 'occ-1', { attendeeId });

  /**
   * Each lock after the acting user's waits: the event's share until half an
   * hour after the request began, the attendee's until an hour after. A
   * clock read between the locks reads a time the write must not use.
   */
  const waitOnEachLock = () => {
    db.$queryRaw.mockImplementation((async (query: unknown) => {
      const rows = lockRow(query);
      const text = rawQueryText(query);

      if (text === 'SELECT id FROM events WHERE id = ? FOR SHARE') {
        jest.setSystemTime(at(0.5));
      } else if (text === ATTENDEE_SHARE) {
        jest.setSystemTime(at(1));
      }

      return rows;
    }) as never);
  };

  describe('checkIn: who is checked in, and by whose authority', () => {
    // The route's check judges a check-in by type alone, and an event role is
    // rendered for each event the actor attends, so a grant from any of them
    // passes it. The service binds it to the row about to be written: the
    // date, the attendee, and each one's event (#458, #1748).
    it("checks the acting user in when no attendee is named, asserting create on their own attendee row and the date's event (#1748)", async () => {
      const checkIn = await checkInSelf();

      expect(db.eventAttendee.findUnique).toHaveBeenCalledWith({
        where: { eventId_userId: { eventId: 'event-1', userId: MOCK_ACTING_USER_ID }, removedAt: null },
        select: { id: true },
      });
      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledTimes(1);
      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventCheckIn, {
        occurrenceId: 'occ-1',
        attendeeId: 'att-self',
        attendee: { userId: MOCK_ACTING_USER_ID, eventId: 'event-1' },
        occurrence: { eventId: 'event-1' },
      });
      expect(checkIn).toMatchObject({
        occurrenceId: 'occ-1',
        attendeeId: 'att-self',
        checkedInAt: NOW,
        checkedInById: MOCK_ACTING_USER_ID,
      });
    });

    // A self grant matches only the actor's own attendee row, so asserting the
    // subject of the attendee named is what keeps a participant from checking
    // in anyone else (#1748).
    it('asserts create on the named attendee’s row, so a self grant fails on someone else’s (#1748)', async () => {
      await checkInOther();

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventCheckIn, {
        occurrenceId: 'occ-1',
        attendeeId: 'att-other',
        attendee: { userId: 'user-other', eventId: 'event-1' },
        occurrence: { eventId: 'event-1' },
      });
    });

    it('refuses a participant naming another attendee with 403, writing nothing (#1748)', async () => {
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException('no grant on this row');
      });

      await expect(checkInOther()).rejects.toBeInstanceOf(ForbiddenException);

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(checkedIn.size).toBe(0);
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The host's create and delete grants bind only the date's event, so the
    // attendee must be read within that event: an attendee row of another
    // event is not on this date's list (#1748).
    //
    // Whether an attendee id is in the event is itself something only this
    // event's hosts may learn. So the authority is checked first, on a subject
    // with no user, which no self grant matches, and only a caller who passes
    // it is told the attendee isn't here.
    it('reads the named attendee within the date’s event, and answers 404 for one who isn’t in it, to a caller who may check anyone in (#1748)', async () => {
      attendees.push(makeEventAttendee({ id: 'att-elsewhere', eventId: 'event-2', userId: 'user-elsewhere' }));

      await expect(checkInOther('att-elsewhere')).rejects.toBeInstanceOf(NotFoundException);

      expect(db.eventAttendee.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'att-elsewhere', eventId: 'event-1' } }),
      );
      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventCheckIn, {
        occurrenceId: 'occ-1',
        attendeeId: 'att-elsewhere',
        attendee: { userId: null, eventId: 'event-1' },
        occurrence: { eventId: 'event-1' },
      });
      expect(order).toEqual(['attendee', 'authority']);
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(checkedIn.size).toBe(0);
    });

    it.each([
      ['an attendee of another event', 'att-elsewhere'],
      ['an id that names no attendee', 'att-nobody'],
    ])('answers 403, never 404, to a caller without the grant who names %s (#1748)', async (_, attendeeId) => {
      attendees.push(makeEventAttendee({ id: 'att-elsewhere', eventId: 'event-2', userId: 'user-elsewhere' }));
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException('no grant on this row');
      });

      await expect(checkInOther(attendeeId)).rejects.toBeInstanceOf(ForbiddenException);

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(checkedIn.size).toBe(0);
    });

    it('refuses an actor who is not an attendee of the event checking themselves in, with 403 (#1748)', async () => {
      attendees = [otherAttendee()];

      await expect(checkInSelf()).rejects.toBeInstanceOf(ForbiddenException);

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(checkedIn.size).toBe(0);
    });

    // Naming your own attendee row is checking yourself in, with the rules a
    // self check-in has (#1748).
    it('treats the acting user’s own attendee row, named, as checking themselves in (#1748)', async () => {
      stored = date({ startDate: at(3), endDate: at(7) });

      await expectRefused(() => checkInOther('att-self'), 400, 'CHECK_IN_NOT_OPEN_YET', { opensAt: at(1) });
    });

    // The actor's authority is decided before anything about the date, so a
    // caller without the grant learns nothing of the date from a 400: not
    // that it has ended, nor that it isn't confirmed (#1747, #1748).
    it('decides the authority before it reads the date or takes the lock, so a refused caller learns nothing of the date (#1748)', async () => {
      stored = liveDate({ endedAt: at(0) });
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        order.push('authority');
        throw new ForbiddenException('no grant on this row');
      });

      await expect(checkInOther()).rejects.toBeInstanceOf(ForbiddenException);

      expect(order).toEqual(['attendee', 'authority']);
      expect(db.eventOccurrence.findUnique).not.toHaveBeenCalled();
    });

    it('checks the authority before the attendee’s own refusals (#1748)', async () => {
      attendees = [otherAttendee({ removedAt: at(-1) })];
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException('no grant on this row');
      });

      await expect(checkInOther()).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('checkIn: which attendees a date takes', () => {
    // Until each date has its own RSVP (#680), the event-wide RSVP decides.
    it("an attendee who isn't attending can't check themselves in, but a host can check them in (#1748, #680)", async () => {
      attendees = [
        ownAttendee({ status: EventParticipationStatus.NotAttending }),
        otherAttendee({ status: EventParticipationStatus.NotAttending }),
      ];

      await expectRefused(checkInSelf, 400, 'CHECK_IN_NOT_ATTENDING', {
        state: EventParticipationStatus.NotAttending,
      });
      expect(db.$transaction).not.toHaveBeenCalled();

      const checkIn = await checkInOther();

      expect(checkIn).toMatchObject({ attendeeId: 'att-other', checkedInById: MOCK_ACTING_USER_ID });
      expect(checkedIn.has('att-other')).toBe(true);
    });

    it.each([EventParticipationStatus.Invited, EventParticipationStatus.Maybe, EventParticipationStatus.Attending])(
      'lets an attendee whose RSVP is %s check themselves in (#1748, #680)',
      async (status) => {
        attendees = [ownAttendee({ status })];

        await expect(checkInSelf()).resolves.toMatchObject({ attendeeId: 'att-self' });
      },
    );

    // An attendee without an account has no user, so nobody can be them:
    // only a host's grant, which binds no attendee, checks them in. The
    // subject carries the null user, which no self grant matches (#488,
    // #1748).
    it('an attendee without an account is checked in by a host (#1748)', async () => {
      const checkIn = await checkInOther('att-guest');

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventCheckIn, {
        occurrenceId: 'occ-1',
        attendeeId: 'att-guest',
        attendee: { userId: null, eventId: 'event-1' },
        occurrence: { eventId: 'event-1' },
      });
      expect(checkIn).toMatchObject({
        attendeeId: 'att-guest',
        checkedInById: MOCK_ACTING_USER_ID,
        attendee: { id: 'att-guest', guestName: 'Sam', user: null },
      });
    });

    // A removal keeps the attendee's row, and with it the check-ins made
    // before it: who came stays true (#551, #1748).
    it('a removed attendee can’t be checked in, and their earlier check-in stays listed (#1748)', async () => {
      const removed = otherAttendee({ removedAt: at(-1) });
      attendees = [ownAttendee(), removed];
      const earlier = checkInRow({ checkedInAt: at(-2) });
      db.eventCheckIn.findMany.mockResolvedValue([earlier] as never);
      db.eventCheckIn.count.mockResolvedValue(1);

      await expectRefused(checkInOther, 400, 'CHECK_IN_ATTENDEE_REMOVED');
      expect(db.$transaction).not.toHaveBeenCalled();

      const page = await service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }));

      expect(page).toEqual({ rows: [{ ...earlier, attendee: summaryOf(removed) }], total: 1 });
      // Neither the check-ins nor the attendees they name are filtered on the
      // removal.
      expect(db.eventCheckIn.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { occurrenceId: 'occ-1', occurrence: { is: { eventId: 'event-1' } }, AND: [COND] },
        }),
      );
      expect(db.eventAttendee.findMany).toHaveBeenLastCalledWith({
        where: { id: { in: ['att-other'] }, AND: [COND] },
        select: ATTENDEE_SUMMARY_SELECT,
      });
    });

    /** While the event's share waits, `change` commits to the attendees. */
    const commitWhileWaiting = (change: () => void) => {
      db.$queryRaw.mockImplementation((async (query: unknown) => {
        if (rawQueryText(query) === 'SELECT id FROM events WHERE id = ? FOR SHARE') {
          change();
        }

        return lockRow(query);
      }) as never);
    };

    // An RSVP and a removal take the event's share, then update the
    // attendee's row, and the first read isn't locked. The attendee's share
    // waits for either one, and reads the row it left (#1748).
    it('refuses a check-in of an attendee removed after the first read, reading them again under their share (#1748)', async () => {
      commitWhileWaiting(() => {
        attendees = [ownAttendee(), otherAttendee({ removedAt: at(0) })];
      });

      await expectRefused(checkInOther, 400, 'CHECK_IN_ATTENDEE_REMOVED');
      expect(order.filter((step) => /FOR /.test(step))).toContain(ATTENDEE_SHARE);
      expect(db.eventOccurrence.findUnique).not.toHaveBeenCalled();
    });

    it('refuses an attendee checking themselves in whose RSVP changed to Not attending after the first read (#1748, #680)', async () => {
      commitWhileWaiting(() => {
        attendees = [ownAttendee({ status: EventParticipationStatus.NotAttending }), otherAttendee()];
      });

      await expectRefused(checkInSelf, 400, 'CHECK_IN_NOT_ATTENDING', {
        state: EventParticipationStatus.NotAttending,
      });
    });

    it('lets a host check in an attendee whose RSVP changed to Not attending after the first read (#1748, #680)', async () => {
      commitWhileWaiting(() => {
        attendees = [ownAttendee(), otherAttendee({ status: EventParticipationStatus.NotAttending })];
      });

      await expect(checkInOther()).resolves.toMatchObject({ attendeeId: 'att-other' });
    });
  });

  describe('checkIn: which dates take it', () => {
    // An archived event is put away, so none of its dates takes a check-in,
    // which could make one live (#1748).
    it('refuses a date of an archived event with EVENT_ARCHIVED, after the authority (#1748)', async () => {
      db.event.findUnique.mockResolvedValue({ archivedAt: new Date(NOW.getTime() - 60_000) } as never);

      await expectRefused(checkInOther, 400, 'EVENT_ARCHIVED', { message: t('errors.event.archived') });
      expect(order.indexOf('authority')).toBeGreaterThanOrEqual(0);
    });

    // Checked first, as the list checks it, so a missing event answers 404
    // rather than the 403 of a caller who attends nothing there (#1748).
    it.each([
      { who: 'the acting user', run: () => checkInSelf() },
      { who: 'another attendee', run: () => checkInOther() },
    ])(
      'answers 404 for an event that does not exist, checking in $who, before any authority (#1748)',
      async ({ run }) => {
        db.event.count.mockResolvedValue(0);

        await expect(run()).rejects.toThrow(new NotFoundException(t('errors.event.not_found', { id: 'event-1' })));
        expect(order).not.toContain('authority');
        expect(order).not.toContain('attendee');
      },
    );

    // A host's open, end and reopen take the event's row `FOR NO KEY UPDATE`,
    // which a share conflicts with, so each takes turns with a check-in.
    // Check-ins share the lock, so they don't wait on each other (#1748).
    it("shares the event's row lock, then reads the date and the clock under it, then writes (#1748)", async () => {
      await checkInSelf();

      const lock = order.findIndex((step) => /^SELECT id FROM events WHERE id = \? FOR SHARE$/.test(step));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('authority')).toBeLessThan(lock);
      expect(order.indexOf('date')).toBeGreaterThan(lock);
      expect(order.indexOf('clock')).toBeGreaterThan(lock);
      expect(order.indexOf('create')).toBeGreaterThan(order.indexOf('clock'));
      expect(order.some((step) => /FOR NO KEY UPDATE/.test(step))).toBe(false);
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledTimes(1);
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1' },
        select: expect.objectContaining({
          label: true,
          status: true,
          startDate: true,
          endDate: true,
          openedAt: true,
          endedAt: true,
          reopenedAt: true,
          cancelledAt: true,
        }),
      });
    });

    // The insert takes the acting user's row as a key share through its
    // foreign key, and the account's deletion locks that row before the
    // attendee's. Taking the user's row first, as a chat write does, keeps
    // the two from waiting on each other (#1748).
    it.each([
      ['an attendee checking themselves in', () => service.checkIn('event-1', 'occ-1', {})],
      ['a host checking someone else in', () => service.checkIn('event-1', 'occ-1', { attendeeId: 'att-other' })],
    ])(
      "takes the acting user's row FOR KEY SHARE as the first lock, before the event's share and the attendee's, for %s (#1748)",
      async (_, run) => {
        await run();

        const locks = order.filter((step) => /^SELECT .+ FOR /.test(step));
        expect(locks).toEqual([
          'SELECT id FROM users WHERE id = ? FOR KEY SHARE',
          'SELECT id FROM events WHERE id = ? FOR SHARE',
          ATTENDEE_SHARE,
        ]);
        const userLock = db.$queryRaw.mock.calls
          .map(([query]) => query as Prisma.Sql)
          .find((query) => rawQueryText(query).startsWith('SELECT id FROM users'));
        expect(userLock?.values).toEqual([MOCK_ACTING_USER_ID]);
      },
    );

    // The account is deleted after the first read and before its row is
    // held. Nobody is left to record as who checked the attendee in, so the
    // write is refused before it fails on the foreign key (#1748).
    it.each([
      ['an attendee checking themselves in', () => service.checkIn('event-1', 'occ-1', {})],
      ['a host checking someone else in', () => service.checkIn('event-1', 'occ-1', { attendeeId: 'att-other' })],
    ])(
      "answers 401 ACCOUNT_DELETED when the acting user's account was deleted before its row was held, for %s (#1748, #1824)",
      async (_, run) => {
        accounts.clear();

        const refusal = await run().catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(AccountDeletedError);
        expect((refusal as AccountDeletedError).getStatus()).toBe(Http.Unauthorized);

        expect(order.filter((step) => /^SELECT .+ FOR /.test(step))).toEqual([
          'SELECT id FROM users WHERE id = ? FOR KEY SHARE',
        ]);
        expect(db.eventCheckIn.createManyAndReturn).not.toHaveBeenCalled();
        expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      },
    );

    // An actor who isn't a user has no row to hold (#802).
    it('takes no user row for an actor who is not a user (#802, #1748)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException('not a user');
      });

      await checkInOther();

      expect(order.some((step) => /FROM users/.test(step))).toBe(false);
      expect(order).toContain('SELECT id FROM events WHERE id = ? FOR SHARE');
    });

    // A write that stamps a date's live state judges and stamps at the time
    // it took its locks, the time its domain event carries, so no stamp is
    // earlier than a change that committed while it waited (#1747).
    it('judges the date, and stamps the check-in, at the time it took the shares, after the locks waited (#1748)', async () => {
      waitOnEachLock();

      const checkIn = await checkInOther();

      expect(checkIn.checkedInAt).toEqual(at(1));
      expect(stored?.openedAt).toEqual(at(1));
      expect(emitted(CheckInEvents.CheckedIn)[0].initiatedAt).toEqual(at(1));
      expect(emitted(OccurrenceEvents.OccurrenceOpened)[0].initiatedAt).toEqual(at(1));
    });

    // The wait can outlast the opening window, and the check-in is judged
    // when the shares were taken, so the window that closed while it waited
    // refuses it (#1747).
    it('refuses a check-in that waited on the locks past the close of the opening window (#1748)', async () => {
      // The window closes three quarters of an hour after the request
      // begins: after the event's share is taken, and before the attendee's.
      stored = date({ startDate: at(-20), endDate: at(-11.25) });
      waitOnEachLock();

      await expectRefused(checkInOther, 400, 'CHECK_IN_TOO_LATE', { closesAt: at(0.75) });
    });

    it('answers 404 for a date that isn’t in the event, writing nothing (#1748)', async () => {
      stored = date({ eventId: 'event-2' });

      await expect(checkInSelf()).rejects.toBeInstanceOf(NotFoundException);

      expect(checkedIn.size).toBe(0);
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("answers the event's 404 from under the lock when the event is deleted, writing nothing (#1065, #1748)", async () => {
      // There before the transaction, and gone once the share is taken.
      db.event.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      await expect(checkInSelf()).rejects.toBeInstanceOf(NotFoundException);

      expect(order).toContain('SELECT id FROM events WHERE id = ? FOR SHARE');
      expect(db.event.count).toHaveBeenCalledTimes(2);
      expect(db.eventOccurrence.findUnique).not.toHaveBeenCalled();
      expect(checkedIn.size).toBe(0);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it.each([OccurrenceStatus.Proposed, OccurrenceStatus.Declined, OccurrenceStatus.Cancelled] as const)(
      'refuses a %s date with OCCURRENCE_NOT_CONFIRMED (#1748)',
      async (status) => {
        stored = date({ status });

        await expectRefused(checkInSelf, 400, 'OCCURRENCE_NOT_CONFIRMED', { state: status });
      },
    );

    it('refuses a date a host ended with OCCURRENCE_ENDED, for an attendee and a host alike (#1748)', async () => {
      stored = liveDate({ endedAt: at(0) });

      await expectRefused(checkInSelf, 400, 'OCCURRENCE_ENDED');
      await expectRefused(checkInOther, 400, 'OCCURRENCE_ENDED');
    });

    // Nothing writes the end of a date that runs out on its own: an admin who
    // lowers the setting to 1 hour ends a date that went live 2 hours ago, on
    // its next check-in, with no job and no error (#1747).
    it('a date past its automatic end refuses check-ins with OCCURRENCE_ENDED (#1748)', async () => {
      stored = date({ startDate: at(-2), endDate: null, openedAt: at(-2) });

      // Control: on the default 12 hours the date is live, and takes one.
      await expect(checkInOther('att-guest')).resolves.toMatchObject({ attendeeId: 'att-guest' });
      checkedIn.clear();
      emitter.emit.mockClear();
      db.eventOccurrence.updateMany.mockClear();

      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 1 } as never);

      await expectRefused(checkInSelf, 400, 'OCCURRENCE_ENDED');
      await expectRefused(checkInOther, 400, 'OCCURRENCE_ENDED');
    });

    it('refuses an attendee checking themselves in 3 hours before the start with CHECK_IN_NOT_OPEN_YET and when they can, while a host checks them in (#1748)', async () => {
      stored = date({ startDate: at(3), endDate: at(7) });

      await expectRefused(checkInSelf, 400, 'CHECK_IN_NOT_OPEN_YET', { opensAt: at(1) });

      await expect(checkInOther()).resolves.toMatchObject({ attendeeId: 'att-other' });
    });

    // How early an attendee checks themselves in is the server's setting,
    // read with the clock in the write's transaction, so an admin's change
    // applies to the next check-in (#1748).
    it('reads how early an attendee checks themselves in from the server setting, in the same read as the clock (#1748)', async () => {
      stored = date({ startDate: at(3), endDate: at(7) });
      db.systemSetting.findFirst.mockImplementation((async () => {
        order.push('clock');
        return { liveDateAutoEndHours: 12, selfCheckInHoursBeforeStart: 4 };
      }) as never);

      await expect(checkInSelf()).resolves.toMatchObject({ attendeeId: 'att-self' });
      expect(db.systemSetting.findFirst).toHaveBeenCalledTimes(1);
      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
    });

    it('refuses an attendee checking themselves in before the setting’s hours, saying when they can (#1748)', async () => {
      stored = date({ startDate: at(1), endDate: at(5) });
      db.systemSetting.findFirst.mockResolvedValue({
        liveDateAutoEndHours: 12,
        selfCheckInHoursBeforeStart: 0,
      } as never);

      await expectRefused(checkInSelf, 400, 'CHECK_IN_NOT_OPEN_YET', { opensAt: at(1) });
    });

    it('refuses an attendee checking themselves in to a date with no start until it is live, with a null opensAt (#1748)', async () => {
      stored = date({ startDate: null, endDate: null });

      await expectRefused(checkInSelf, 400, 'CHECK_IN_NOT_OPEN_YET', { opensAt: null });

      // A host has opened it since.
      stored = date({ startDate: null, endDate: null, openedAt: at(0) });

      await expect(checkInSelf()).resolves.toMatchObject({ attendeeId: 'att-self' });
    });

    it("refuses a host's check-in before the date's opening window with CHECK_IN_NOT_OPEN_YET and when it opens (#1748)", async () => {
      stored = date({ startDate: at(13), endDate: at(17) });

      await expectRefused(checkInOther, 400, 'CHECK_IN_NOT_OPEN_YET', { opensAt: at(1) });
    });

    it('refuses a check-in once the opening window has closed on a date nobody opened, with CHECK_IN_TOO_LATE (#1748)', async () => {
      stored = date({ startDate: at(-20), endDate: at(-13) });

      await expectRefused(checkInOther, 400, 'CHECK_IN_TOO_LATE', { closesAt: at(-1) });
      await expectRefused(checkInSelf, 400, 'CHECK_IN_TOO_LATE', { closesAt: at(-1) });
    });

    // A date cancelled while live ended with its cancel; one cancelled before
    // anyone opened it never went live (#1747, #1748).
    it('refuses a date cancelled while live with OCCURRENCE_ENDED, and one cancelled before it was live with OCCURRENCE_NOT_CONFIRMED', async () => {
      stored = liveDate({ status: OccurrenceStatus.Cancelled, cancelledAt: at(0) });

      await expectRefused(checkInSelf, 400, 'OCCURRENCE_ENDED');

      stored = date({ status: OccurrenceStatus.Cancelled, cancelledAt: at(0) });

      await expectRefused(checkInSelf, 400, 'OCCURRENCE_NOT_CONFIRMED', { state: OccurrenceStatus.Cancelled });
    });
  });

  describe('checkIn: the write', () => {
    it('writes one check-in, skipping a duplicate rather than failing on the unique key (#1748)', async () => {
      await checkInOther();

      expect(db.eventCheckIn.createManyAndReturn).toHaveBeenCalledWith({
        data: [
          { occurrenceId: 'occ-1', attendeeId: 'att-other', checkedInAt: NOW, checkedInById: MOCK_ACTING_USER_ID },
        ],
        skipDuplicates: true,
      });
    });

    it('refuses a second check-in of the same attendee with 409 CHECK_IN_ALREADY_EXISTS, leaving the first as it was (#1748)', async () => {
      stored = liveDate();
      const first = checkInRow({ attendeeId: 'att-other' });
      checkedIn.set('att-other', first);

      const refusal = await refusalOf(checkInOther);

      expect(refusal.getStatus()).toBe(409);
      expect(refusal.getResponse()).toMatchObject({ code: 'CHECK_IN_ALREADY_EXISTS' });
      expect(checkedIn.get('att-other')).toBe(first);
      expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // A second check-in arriving at a date nobody has opened must not open it
    // either: nothing was written, so nothing changed (#1748).
    it('leaves a date nobody has opened as it is when the attendee was checked in already (#1748)', async () => {
      checkedIn.set('att-other', checkInRow({ attendeeId: 'att-other' }));

      await expect(checkInOther()).rejects.toMatchObject({ status: 409 });

      expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
      expect(stored?.openedAt).toBeNull();
    });

    it('the first check-in stamps openedAt and emits an open via check-in (#1748)', async () => {
      const checkIn = await checkInSelf();

      // Who opened it stays empty: the check-in says who (#1748).
      expect(db.eventOccurrence.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { openedAt: checkIn.checkedInAt } }),
      );
      expect(stored).toMatchObject({ openedAt: NOW, openedById: null });

      const [opened] = emitted(OccurrenceEvents.OccurrenceOpened);
      expect(opened).toBeInstanceOf(OccurrenceLiveChangedEvent);
      expect(opened.action).toBe('update');
      expect(opened.subjectId).toBe('occ-1');
      expect(opened.before).toEqual({
        id: 'occ-1',
        eventId: 'event-1',
        openedAt: null,
        endedAt: null,
        reopenedAt: null,
      });
      expect(opened.after).toEqual({ id: 'occ-1', eventId: 'event-1', openedAt: NOW, endedAt: null, reopenedAt: null });
      expect(opened.occurrenceLabel).toBe('Saturday');
      expect(opened.actingUserId).toBe(MOCK_ACTING_USER_ID);
      expect(opened.via).toBe('check_in');
      expect(opened.initiatedAt).toEqual(NOW);
    });

    // Two first check-ins, or one racing a host's open, must stamp when the
    // date went live once and never move it: the write matches only a date
    // nobody has opened, and only a Confirmed one goes live (#1747, #1748).
    it('the stamp is conditional on openedAt being empty (#1748)', async () => {
      await checkInSelf();

      expect(db.eventOccurrence.updateMany).toHaveBeenCalledTimes(1);
      expect(db.eventOccurrence.updateMany).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Confirmed, openedAt: null },
        data: { openedAt: NOW },
      });
    });

    it('emits no open when another check-in, or a host, opened the date first (#1748)', async () => {
      // The date read under the lock was not open, and the stamp then matched
      // no row: someone else's write landed in between.
      db.eventOccurrence.updateMany.mockImplementation((async () => {
        order.push('stamp');
        return { count: 0 };
      }) as never);

      const checkIn = await checkInSelf();

      expect(checkIn).toMatchObject({ attendeeId: 'att-self' });
      expect(emitted(CheckInEvents.CheckedIn)).toHaveLength(1);
      expect(emitted(OccurrenceEvents.OccurrenceOpened)).toEqual([]);
    });

    it('a check-in on a live date leaves openedAt alone (#1748)', async () => {
      const live = liveDate();
      stored = live;

      await checkInSelf();

      // The stamp matches only a date nobody has opened, so it changes nothing
      // here, and nothing says the date opened.
      expect(stored).toEqual(live);
      expect(emitted(OccurrenceEvents.OccurrenceOpened)).toEqual([]);
      expect(emitted(CheckInEvents.CheckedIn)).toHaveLength(1);
    });

    it('emits the check-in after the commit, as a create of the row it wrote, and tells nobody else (#1748)', async () => {
      stored = liveDate();

      const checkIn = await checkInOther();

      expect(order.indexOf('emit')).toBeGreaterThan(order.indexOf('commit'));
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [name, event] = emitter.emit.mock.calls[0];
      expect(name).toBe(CheckInEvents.CheckedIn);
      expect(name).toBe('event.check_in.created');
      expect(event).toBeInstanceOf(CheckedInEvent);
      expect(event.action).toBe('create');
      expect(event.subject).toBe(ResourceType.EventCheckIn);
      expect(event.subjectId).toBe(checkIn.id);
      expect(event.before).toBeNull();
      expect(event.after).toEqual({
        id: checkIn.id,
        occurrenceId: 'occ-1',
        attendeeId: 'att-other',
        checkedInAt: NOW,
        checkedInById: MOCK_ACTING_USER_ID,
      });
      expect(event.initiatedAt).toEqual(NOW);
    });

    it('emits the check-in before the open it caused, both after the commit (#1748)', async () => {
      await checkInSelf();

      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([
        CheckInEvents.CheckedIn,
        OccurrenceEvents.OccurrenceOpened,
      ]);
      expect(order.filter((step) => step === 'commit' || step === 'emit')).toEqual(['commit', 'emit', 'emit']);
    });

    // The attendee is read on their own, under the attendee read ceiling,
    // never through the check-in's own select, so a key that reads check-ins
    // and not attendees isn't served their names (#559, #1213).
    it('answers with the check-in and its attendee, read under the attendee read ceiling before the write (#1748)', async () => {
      const checkIn = await checkInOther();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, { id: { in: ['att-other'] } });
      expect(order.indexOf('named')).toBeLessThan(order.indexOf('create'));
      expect(checkIn).toEqual({
        id: 'ci-att-other',
        occurrenceId: 'occ-1',
        attendeeId: 'att-other',
        checkedInAt: NOW,
        checkedInById: MOCK_ACTING_USER_ID,
        attendee: summaryOf(otherAttendee()),
      });
    });

    it('answers with a null attendee for an actor who may not read them (#1748)', async () => {
      db.eventAttendee.findMany.mockResolvedValue([]);

      await expect(checkInOther()).resolves.toMatchObject({ attendeeId: 'att-other', attendee: null });
    });

    it('records no user for a check-in an actor who is not a user makes (#802, #1748)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException('not a user');
      });

      const checkIn = await checkInOther();

      expect(checkIn.checkedInById).toBeNull();
      expect(emitted(OccurrenceEvents.OccurrenceOpened)[0].actingUserId).toBeNull();
    });

    // A check-in is a create, so a write its ceiling alone refused says so
    // in a create's words (#1748).
    it('answers 403 in a create’s words when the write matched no row, emitting nothing (#1748)', async () => {
      db.eventCheckIn.createManyAndReturn.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found.', { code: 'P2025', clientVersion: 'test' }),
      );

      await expect(checkInSelf()).rejects.toThrow(new ForbiddenException(t('common.forbidden.create')));

      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('logs a failed write as a failure and rethrows it, emitting nothing (#238, #1748)', async () => {
      const failure = new Error('connection lost');
      db.eventCheckIn.createManyAndReturn.mockRejectedValue(failure);

      await expect(checkInSelf()).rejects.toBe(failure);

      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('connection lost'), expect.any(String));
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('checkInWithin', () => {
    const clock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now: NOW };

    // For a caller that checks an attendee in as part of its own write, such
    // as taking a seat (#1751): a duplicate is skipped, never raised, since a
    // unique-key failure would end the caller's transaction.
    it('checks the attendee in when they aren’t already, and says whether it made the date live (#1748)', async () => {
      const outcome = await service.checkInWithin(
        db as unknown as Prisma.TransactionClient,
        { id: 'occ-1', eventId: 'event-1' },
        otherAttendee(),
        'user-host',
        clock,
      );

      expect(outcome).toEqual({
        created: true,
        opened: true,
        checkIn: {
          id: 'ci-att-other',
          occurrenceId: 'occ-1',
          attendeeId: 'att-other',
          checkedInAt: NOW,
          checkedInById: 'user-host',
        },
      });
      // It announces nothing: its caller does, once its own write commits.
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('writes nothing for an attendee who is checked in already, and says so (#1748)', async () => {
      checkedIn.set('att-other', checkInRow({ attendeeId: 'att-other' }));

      const outcome = await service.checkInWithin(
        db as unknown as Prisma.TransactionClient,
        { id: 'occ-1', eventId: 'event-1' },
        otherAttendee(),
        'user-host',
        clock,
      );

      expect(outcome).toEqual({ created: false });
      expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
    });

    // Nothing in the database ties a check-in's attendee to its date's event:
    // the two are separate keys. A caller that passed an attendee of another
    // event, or one removed from this one, or a date of another event than
    // the attendee's, has a bug, and the method fails loudly rather than write
    // the row (#1748).
    it.each([
      ['an attendee of another event', { id: 'occ-1', eventId: 'event-1' }, otherAttendee({ eventId: 'event-2' })],
      ['an attendee removed from the event', { id: 'occ-1', eventId: 'event-1' }, otherAttendee({ removedAt: at(-1) })],
      ['a date of another event', { id: 'occ-2', eventId: 'event-2' }, otherAttendee()],
    ])('throws, writing nothing, when its caller passes %s (#1748)', async (_, date, attendee) => {
      await expect(
        service.checkInWithin(db as unknown as Prisma.TransactionClient, date, attendee, 'user-host', clock),
      ).rejects.toThrow(/attendee att-other/);

      expect(db.eventCheckIn.createManyAndReturn).not.toHaveBeenCalled();
      expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('undoCheckIn', () => {
    const existing = checkInRow();

    it('answers 404 for an event that does not exist, before the check-in is read (#1748)', async () => {
      db.event.count.mockResolvedValue(0);

      await expect(service.undoCheckIn('event-1', 'occ-1', existing.id)).rejects.toThrow(
        new NotFoundException(t('errors.event.not_found', { id: 'event-1' })),
      );
      expect(db.eventCheckIn.findUnique).not.toHaveBeenCalled();
    });

    /** The check-in the reads find, within the caller's ceiling or not, and the one the delete removes. */
    const checkInIs = (row: EventCheckIn | null, { withinCeiling = true } = {}) => {
      db.eventCheckIn.findUnique.mockImplementation((async (args: { where: { AND?: unknown; id: string } }) => {
        order.push('AND' in args.where ? 'check-in' : 'check-in-present');

        if (row === null || row.id !== args.where.id) {
          return null;
        }

        return 'AND' in args.where && !withinCeiling ? null : row;
      }) as never);
      db.eventCheckIn.deleteMany.mockImplementation((async () => {
        order.push('delete');
        return { count: row === null || !withinCeiling ? 0 : 1 };
      }) as never);
    };

    // The check-in's row is locked as the delete would lock it, before it is
    // read, so the row read is the row deleted: a change to it, such as its
    // maker's account being deleted, waits for the undo (#1748).
    it("shares the event's row lock, locks the check-in's row, then reads it within the delete ceiling, then the date and the clock, then deletes it (#1748)", async () => {
      checkInIs(existing);

      await service.undoCheckIn('event-1', 'occ-1', 'ci-1');

      const lock = order.findIndex((step) => /^SELECT id FROM events WHERE id = \? FOR SHARE$/.test(step));
      expect(lock).toBeGreaterThanOrEqual(0);
      const rowLock = order.indexOf('SELECT id FROM event_check_ins WHERE id = ? FOR UPDATE');
      expect(rowLock).toBeGreaterThan(lock);
      expect(order.indexOf('check-in')).toBeGreaterThan(rowLock);
      const rowLockQuery = db.$queryRaw.mock.calls
        .map(([query]) => query as Prisma.Sql)
        .find((query) => rawQueryText(query).startsWith('SELECT id FROM event_check_ins'));
      expect(rowLockQuery?.values).toEqual(['ci-1']);
      expect(order.indexOf('date')).toBeGreaterThan(order.indexOf('check-in'));
      expect(order.indexOf('clock')).toBeGreaterThan(order.indexOf('check-in'));
      expect(order.indexOf('delete')).toBeGreaterThan(order.indexOf('date'));
      expect(order.indexOf('delete')).toBeGreaterThan(order.indexOf('clock'));
      expect(order.some((step) => /FOR NO KEY UPDATE/.test(step))).toBe(false);
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1' },
        select: expect.objectContaining({ status: true, openedAt: true, endedAt: true, cancelledAt: true }),
      });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventCheckIn,
        Action.delete,
      );
      // The check-in is one of this date's, and the date one of this event's.
      expect(db.eventCheckIn.findUnique).toHaveBeenCalledWith({
        where: { id: 'ci-1', occurrenceId: 'occ-1', occurrence: { is: { eventId: 'event-1' } }, AND: [COND] },
      });
      expect(db.eventCheckIn.deleteMany).toHaveBeenCalledWith({
        where: { id: 'ci-1', occurrenceId: 'occ-1', AND: [COND] },
      });
    });

    it('answers with the check-in it removed and its attendee, and emits its undo after the commit (#1748)', async () => {
      checkInIs(existing);

      const removed = await service.undoCheckIn('event-1', 'occ-1', 'ci-1');

      expect(removed).toEqual({ ...existing, attendee: summaryOf(otherAttendee()) });
      expect(order.indexOf('emit')).toBeGreaterThan(order.indexOf('commit'));
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [name, event] = emitter.emit.mock.calls[0];
      expect(name).toBe(CheckInEvents.CheckInUndone);
      expect(name).toBe('event.check_in.undone');
      expect(event).toBeInstanceOf(CheckInUndoneEvent);
      expect(event.action).toBe('delete');
      expect(event.subject).toBe(ResourceType.EventCheckIn);
      expect(event.subjectId).toBe('ci-1');
      // The audit log keeps the check-in the delete removed (#1748).
      expect(event.before).toEqual(existing);
      expect(event.after).toBeNull();
      expect(event.initiatedAt).toEqual(NOW);
    });

    // The date did go live, and a host can end it: taking back the check-in
    // that opened it doesn't take that back (#1748).
    it('undoing the check-in that opened the date leaves it live (#1748)', async () => {
      const opening = await checkInSelf();
      expect(stored?.openedAt).toEqual(NOW);
      db.eventOccurrence.updateMany.mockClear();
      emitter.emit.mockClear();
      checkInIs(opening);

      await service.undoCheckIn('event-1', 'occ-1', opening.id);

      expect(stored?.openedAt).toEqual(NOW);
      expect(db.eventOccurrence.updateMany).not.toHaveBeenCalled();
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([CheckInEvents.CheckInUndone]);
    });

    // An ended date takes no change but a play, and an undo goes through the
    // shared guard every other change does: a host reopens the date to
    // correct who came (#1747, #1748).
    it('refuses an undo of a check-in to a date a host ended with OCCURRENCE_ENDED, deleting nothing (#1748)', async () => {
      stored = liveDate({ endedAt: at(0) });
      checkInIs(existing);

      const refusal = await refusalOf(() => service.undoCheckIn('event-1', 'occ-1', 'ci-1'));

      expect(refusal.getStatus()).toBe(400);
      expect(refusal.getResponse()).toMatchObject({
        code: 'OCCURRENCE_ENDED',
        message: t('errors.occurrence.live.ended'),
      });
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // A date cancelled while it was live ended with its cancel, and can't be
    // reopened, so the refusal says so in the cancelled wording (#1747, #1748).
    it('refuses an undo of a check-in to a date cancelled while live with OCCURRENCE_ENDED in the cancelled wording (#1748)', async () => {
      stored = liveDate({ status: OccurrenceStatus.Cancelled, cancelledAt: at(0) });
      checkInIs(existing);

      const refusal = await refusalOf(() => service.undoCheckIn('event-1', 'occ-1', 'ci-1'));

      expect(refusal.getResponse()).toMatchObject({
        code: 'OCCURRENCE_ENDED',
        message: t('errors.occurrence.live.ended_cancelled'),
      });
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
    });

    // Nothing writes the end of a date that runs out on its own, so the
    // guard works it out from the setting, as every read does (#1747).
    it('refuses an undo of a check-in to a date past its automatic end with OCCURRENCE_ENDED (#1748)', async () => {
      stored = date({ startDate: at(-2), endDate: null, openedAt: at(-2) });
      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 1 } as never);
      checkInIs(existing);

      const refusal = await refusalOf(() => service.undoCheckIn('event-1', 'occ-1', 'ci-1'));

      expect(refusal.getResponse()).toMatchObject({ code: 'OCCURRENCE_ENDED' });
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
    });

    // A write judges the date at the time its request began, however long it
    // waited for the lock (#1747).
    it('judges the date at the time the request began (#1748)', async () => {
      // The date ends on its own ten hours after the request begins, and the
      // wait for the lock outlasts it.
      stored = date({ startDate: at(-2), endDate: null, openedAt: at(-2) });
      checkInIs(existing);
      db.$queryRaw.mockImplementation((async (query: unknown) => {
        order.push(rawQueryText(query));
        jest.setSystemTime(at(11));
        return [];
      }) as never);

      await expect(service.undoCheckIn('event-1', 'occ-1', 'ci-1')).resolves.toMatchObject({ id: 'ci-1' });
      expect(emitted(CheckInEvents.CheckInUndone)[0].initiatedAt).toEqual(NOW);
    });

    // The actor's authority is decided before the date's state, so a caller
    // who may not undo the check-in learns nothing of the date from a 400
    // (#677, #1748).
    it('answers 403 before anything about the date, to a caller outside the ceiling of a check-in to an ended date (#1748)', async () => {
      stored = liveDate({ endedAt: at(0) });
      checkInIs(existing, { withinCeiling: false });

      await expect(service.undoCheckIn('event-1', 'occ-1', 'ci-1')).rejects.toBeInstanceOf(ForbiddenException);

      expect(db.eventOccurrence.findUnique).not.toHaveBeenCalled();
      expect(db.systemSetting.findFirst).not.toHaveBeenCalled();
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
    });

    it('answers 404 CHECK_IN_NOT_FOUND for a check-in that isn’t one of the date’s, deleting nothing (#1748)', async () => {
      checkInIs(null);

      const refusal = await refusalOf(() => service.undoCheckIn('event-1', 'occ-1', 'ci-gone'));

      expect(refusal.getStatus()).toBe(404);
      expect(refusal.getResponse()).toMatchObject({ code: 'CHECK_IN_NOT_FOUND' });
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The route's check passes for a host of any event. The check-in's own
    // ceiling, bound to the events the actor hosts, is what refuses (#1748).
    it('answers 403 to a caller whose delete ceiling matches none of the date’s check-ins, deleting nothing (#1748)', async () => {
      checkInIs(existing, { withinCeiling: false });

      await expect(service.undoCheckIn('event-1', 'occ-1', 'ci-1')).rejects.toBeInstanceOf(ForbiddenException);

      expect(order).toContain('check-in-present');
      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // Undos share the event's lock, so two can read the same check-in. The
    // second's delete matches no row, and answers as one arriving after the
    // first would (#1064, #1748).
    it('answers 404 to an undo that lost a race to another, emitting nothing (#1748)', async () => {
      checkInIs(existing);
      db.eventCheckIn.deleteMany.mockResolvedValue({ count: 0 } as never);

      const refusal = await refusalOf(() => service.undoCheckIn('event-1', 'occ-1', 'ci-1'));

      expect(refusal.getStatus()).toBe(404);
      expect(refusal.getResponse()).toMatchObject({ code: 'CHECK_IN_NOT_FOUND' });
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("answers the event's 404 from under the lock when the event is deleted (#1065, #1748)", async () => {
      // There before the transaction, and gone once the share is taken.
      db.event.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      checkInIs(existing);

      await expect(service.undoCheckIn('event-1', 'occ-1', 'ci-1')).rejects.toBeInstanceOf(NotFoundException);

      expect(order).toContain('SELECT id FROM events WHERE id = ? FOR SHARE');
      expect(db.event.count).toHaveBeenCalledTimes(2);
      expect(db.eventCheckIn.findUnique).not.toHaveBeenCalled();

      expect(db.eventCheckIn.deleteMany).not.toHaveBeenCalled();
    });

    it('logs a failed delete as a failure and rethrows it, emitting nothing (#238, #1748)', async () => {
      checkInIs(existing);
      const failure = new Error('connection lost');
      db.eventCheckIn.deleteMany.mockRejectedValue(failure);

      await expect(service.undoCheckIn('event-1', 'occ-1', 'ci-1')).rejects.toBe(failure);

      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('connection lost'), expect.any(String));
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('listCheckIns', () => {
    const first = checkInRow({ id: 'ci-1', attendeeId: 'att-other', checkedInAt: at(-2) });
    const second = checkInRow({ id: 'ci-2', attendeeId: 'att-guest', checkedInAt: at(-1) });

    // A collection read, composed like one: the path's date, in the path's
    // event, under the caller's read ceiling (#512, #1748).
    it('asks the composer for its where clause, declaring the path’s date and event as its scope (#1748)', async () => {
      await service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.EventCheckIn, Action.read, {
        occurrenceId: 'occ-1',
        occurrence: { is: { eventId: 'event-1' } },
      });
      expect(db.eventCheckIn.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { occurrenceId: 'occ-1', occurrence: { is: { eventId: 'event-1' } }, AND: [COND] },
        }),
      );
    });

    // Check-ins made in one request can't share a time, but `id` keeps the
    // order whole all the same, so pages never trade rows.
    it('lists them in the order they were made, with id breaking ties, one page at a time (#1748)', async () => {
      await service.listCheckIns('event-1', 'occ-1', paginationQuery({ page: 2, limit: 5 }));

      expect(db.eventCheckIn.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ checkedInAt: 'asc' }, { id: 'asc' }], take: 5, skip: 5 }),
      );
    });

    it('counts through the same where as the rows, in one REPEATABLE READ transaction (#1748)', async () => {
      db.eventCheckIn.findMany.mockResolvedValue([first, second] as never);
      db.eventCheckIn.count.mockResolvedValue(7);

      const page = await service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 2 }));

      expect(db.eventCheckIn.count).toHaveBeenCalledWith({
        where: { occurrenceId: 'occ-1', occurrence: { is: { eventId: 'event-1' } }, AND: [COND] },
      });
      expect(batchTransactionCall(db).options).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
      expect(page.total).toBe(7);
    });

    // Each attendee is read once for the page, under the attendee read
    // ceiling, and one the caller can't read is null as a whole (#559, #1213).
    it('names each check-in’s attendee, read under the attendee read ceiling, and leaves one the caller can’t read null (#1748)', async () => {
      db.eventCheckIn.findMany.mockResolvedValue([first, second] as never);
      db.eventCheckIn.count.mockResolvedValue(2);
      db.eventAttendee.findMany.mockResolvedValue([summaryOf(guest())] as never);

      const page = await service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        id: { in: ['att-other', 'att-guest'] },
      });
      expect(page.rows).toEqual([
        { ...first, attendee: null },
        { ...second, attendee: summaryOf(guest()) },
      ]);
    });

    it('answers 404 for a deleted event, and for a date that isn’t in the event (#1748)', async () => {
      db.event.count.mockResolvedValue(0);
      await expect(service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }))).rejects.toBeInstanceOf(
        NotFoundException,
      );

      db.event.count.mockResolvedValue(1);
      stored = date({ eventId: 'event-2' });
      await expect(service.listCheckIns('event-1', 'occ-1', paginationQuery({ limit: 10 }))).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(db.eventCheckIn.findMany).not.toHaveBeenCalled();
    });
  });
});
