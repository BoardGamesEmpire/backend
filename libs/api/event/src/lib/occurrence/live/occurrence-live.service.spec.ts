import type { EventOccurrence } from '@bge/database';
import {
  Action,
  AvailabilityResponse,
  EventParticipationStatus,
  OccurrenceStatus,
  Prisma,
  ResourceType,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createTestingModuleWithDb,
  makeEventOccurrence,
  makeVoterRole,
  MOCK_ACTING_USER_ID,
  rawQueryText,
} from '@bge/testing';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { POLICY_VIEW_INCLUDE } from '../../policy/policy-view';
import { OccurrenceEvents } from '../constants';
import { OccurrenceLiveChangedEvent } from '../events/occurrence.events';
import { OccurrenceLiveService } from './occurrence-live.service';

const COND = { id: 'sentinel-condition' };
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-12T19:00:00.000Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

/** A Confirmed date of event-1 that starts in an hour and runs four, with `overrides`. */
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

/** A live date: opened an hour ago, inside its scheduled hours. */
const liveDate = (overrides: Partial<EventOccurrence> = {}) =>
  date({ startDate: at(-1), endDate: at(3), openedAt: at(-1), openedById: 'user-host', ...overrides });

/** A date a host ended ten minutes ago. */
const endedDate = (overrides: Partial<EventOccurrence> = {}) =>
  liveDate({ endedAt: new Date(NOW.getTime() - 10 * 60_000), endedById: 'user-host', ...overrides });

/** A vote as the vote read selects it, with the date it is matched back to. */
const vote = {
  id: 'v1',
  occurrenceId: 'occ-1',
  attendeeId: 'att-v1',
  response: AvailabilityResponse.Available,
  attendee: { userId: 'user-v1', status: EventParticipationStatus.Attending, removedAt: null, role: makeVoterRole() },
};

const P2025 = () =>
  new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
    code: 'P2025',
    clientVersion: 'test',
  });

describe('OccurrenceLiveService (#1747)', () => {
  let service: OccurrenceLiveService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock };
  let compose: jest.SpyInstance;
  // A refusal the route is specified to give logs nothing at error level, and
  // a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;
  // What happened, in order, across the mocks: each keeps its own call
  // counter, so the order is recorded here.
  let order: string[];
  // The row the write finds, as the reads found it.
  let stored: EventOccurrence | undefined;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    order = [];
    stored = undefined;
    emitter = { emit: jest.fn(() => order.push('emit')) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        OccurrenceLiveService,
        // The REAL composer, over the mocked ability service, so the votes and
        // games reads are the merge they actually run.
        ScopeComposer,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(OccurrenceLiveService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    // The callback runs on the mock as its transaction client; the commit is
    // when it has resolved.
    db.$transaction.mockImplementation((async (run: (tx: MockDatabaseService) => Promise<unknown>) => {
      const result = await run(db);
      order.push('commit');
      return result;
    }) as never);
    db.$queryRaw.mockImplementation((async (query: unknown) => {
      order.push(rawQueryText(query));
      return [];
    }) as never);
    // The event is live under the lock (#1065).
    db.event.count.mockResolvedValue(1);
    db.systemSetting.findFirst.mockImplementation((async () => {
      order.push('clock');
      return { liveDateAutoEndHours: 12 };
    }) as never);
    db.eventPolicy.count.mockResolvedValue(1);
    db.eventAvailabilityVote.findMany.mockImplementation((async () => {
      order.push('votes');
      return [];
    }) as never);
    db.eventGame.findMany.mockResolvedValue([]);
    db.eventAttendee.findMany.mockResolvedValue([]);
    // The write answers with the row as written.
    db.eventOccurrence.update.mockImplementation((async (args: { data: object }) => {
      order.push('write');
      return { ...stored, ...args.data, policy: null };
    }) as never);

    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  /**
   * The date the reads find, the one before the lock (for its id) and the one
   * under it, within the ceiling, and the row the write updates.
   */
  const dateIs = (row: EventOccurrence) => {
    stored = row;
    const read = (async () => {
      order.push('date');
      return row;
    }) as never;
    db.eventOccurrence.findUnique.mockImplementation(read);
  };

  /** The date is in the event, but the caller's ceiling matches none of it. */
  const ceilingMatchesNothing = (row: EventOccurrence) => {
    dateIs(row);
    db.eventOccurrence.findUnique.mockImplementation((async (args: { where: object }) =>
      'AND' in args.where ? null : { id: row.id }) as never);
  };

  const refusalOf = async (run: () => Promise<unknown>) => {
    const rejection: unknown = await run().catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(CodedHttpException);
    return rejection as CodedHttpException;
  };

  /** A 400 with `code`, raised with nothing written or emitted and nothing logged as a failure. */
  const expectRefused = async (run: () => Promise<unknown>, code: string, fields: object = {}) => {
    const refusal = await refusalOf(run);

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toMatchObject({ code, ...fields });
    expect(db.eventOccurrence.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  };

  const actions = [
    {
      name: 'openOccurrence',
      column: 'openedAt',
      guard: { openedAt: null },
      domainEvent: OccurrenceEvents.OccurrenceOpened,
      row: date,
    },
    {
      name: 'endOccurrence',
      column: 'endedAt',
      guard: { endedAt: null },
      domainEvent: OccurrenceEvents.OccurrenceEnded,
      row: liveDate,
    },
    {
      name: 'reopenOccurrence',
      column: 'reopenedAt',
      guard: {},
      domainEvent: OccurrenceEvents.OccurrenceReopened,
      row: endedDate,
    },
  ] as const;

  describe('what open, end and reopen share', () => {
    // The row lock every write to an event's dates takes, so these take turns
    // with them and with the event's cancel (#795, #1747).
    it.each(actions)(
      "$name takes the event's row lock, then reads the date and the clock under it (#1747)",
      async ({ name, row }) => {
        dateIs(row());

        await service[name]('event-1', 'occ-1');

        const lock = order.findIndex((step) => /^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/.test(step));
        expect(lock).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('date', lock)).toBeGreaterThan(lock);
        expect(order.indexOf('clock', lock)).toBeGreaterThan(lock);
        expect(order.indexOf('write')).toBeGreaterThan(order.indexOf('date', lock));
      },
    );

    // Each route checks the column it writes, and the write's ceiling is built
    // from the same column, so a grant bound to the edit or status columns
    // passes neither (#979, #1747).
    it.each(actions)("$name builds the write's ceiling from $column (#1747)", async ({ name, column, row, guard }) => {
      dateIs(row());

      await service[name]('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        column,
      );
      expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'status',
      );
      // The read under the lock carries the ceiling, and the write repeats it
      // with the state the change needs: an open's `openedAt` is stamped once
      // and never moved, even by a writer that doesn't take the lock (#1747, #1748).
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1', AND: [COND] },
        select: expect.objectContaining({ id: true, status: true, openedAt: true, endedAt: true, reopenedAt: true }),
      });
      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'occ-1', eventId: 'event-1', AND: [COND], ...guard },
          include: { policy: { include: POLICY_VIEW_INCLUDE } },
        }),
      );
    });

    it.each(actions)(
      '$name emits after the commit, with the live columns before and after, and nothing about the way it came (#1747)',
      async ({ name, domainEvent, row }) => {
        const before = row();
        dateIs(before);

        const answer = await service[name]('event-1', 'occ-1');

        expect(order.indexOf('emit')).toBeGreaterThan(order.indexOf('commit'));
        expect(emitter.emit).toHaveBeenCalledTimes(1);
        const [emittedName, emitted] = emitter.emit.mock.calls[0];
        expect(emittedName).toBe(domainEvent);
        expect(emitted).toBeInstanceOf(OccurrenceLiveChangedEvent);
        expect(emitted.action).toBe('update');
        expect(emitted.subjectId).toBe('occ-1');
        expect(emitted.before).toEqual({
          id: 'occ-1',
          eventId: 'event-1',
          openedAt: before.openedAt,
          endedAt: before.endedAt,
          reopenedAt: before.reopenedAt,
        });
        expect(emitted.after).toEqual({
          id: 'occ-1',
          eventId: 'event-1',
          openedAt: answer.openedAt,
          endedAt: answer.endedAt,
          reopenedAt: answer.reopenedAt,
        });
        expect(emitted.occurrenceLabel).toBe('Saturday');
        expect(emitted.actingUserId).toBe(MOCK_ACTING_USER_ID);
        // Only a host changes a date's live state in this release; the way it
        // came arrives with the check-in that is the other way (#1748).
        expect(emitted).not.toHaveProperty('via');
      },
    );

    // Read before the write, which changes neither, so a failed read leaves
    // the date as it was (#560, #1747).
    it.each(actions)(
      '$name reads the votes and games before it writes, and answers with them (#1747)',
      async ({ name, row }) => {
        dateIs(row());
        db.eventAvailabilityVote.findMany.mockImplementation((async () => {
          order.push('votes');
          return [vote];
        }) as never);

        const answer = await service[name]('event-1', 'occ-1');

        expect(order.indexOf('votes')).toBeLessThan(order.indexOf('write'));
        expect(compose).toHaveBeenCalledWith(ResourceType.EventAvailabilityVote, Action.read, {
          occurrenceId: { in: ['occ-1'] },
        });
        expect(compose).toHaveBeenCalledWith(ResourceType.EventGame, Action.read, { occurrenceId: { in: ['occ-1'] } });
        expect(answer.availabilityVotes).toEqual([
          {
            id: 'v1',
            attendeeId: 'att-v1',
            response: AvailabilityResponse.Available,
            attendee: { userId: 'user-v1' },
            eligible: true,
          },
        ]);
        expect(answer.games).toEqual([]);
      },
    );

    it.each(actions)('$name answers 404 for a date not in the event, writing nothing (#1747)', async ({ name }) => {
      db.eventOccurrence.findUnique.mockResolvedValue(null);

      await expect(service[name]('event-1', 'occ-missing')).rejects.toThrow(
        new NotFoundException(t('errors.occurrence.not_found', { occurrenceId: 'occ-missing', eventId: 'event-1' })),
      );
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
    });

    // A change that lost a race to the date's removal answers as one arriving
    // second would (#1064).
    it.each(actions)('$name answers 404 for a date removed before it held the lock (#1747)', async ({ name, row }) => {
      dateIs(row());
      // Found before the lock, and by neither read under it.
      db.eventOccurrence.findUnique.mockResolvedValue(null).mockResolvedValueOnce({ id: 'occ-1' } as never);

      await expect(service[name]('event-1', 'occ-1')).rejects.toThrow(
        new NotFoundException(t('errors.occurrence.not_found', { occurrenceId: 'occ-1', eventId: 'event-1' })),
      );
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // Authority is decided before the date's state, so a host of another
    // event, whose grant passes the route's check, gets 403 here and never a
    // 400 that tells them whether this date is live, as a removal answers
    // (#677, #1747). Each date below would draw a 400 from a caller who may
    // change it.
    it.each([
      { name: 'openOccurrence', row: liveDate, refusal: 'OCCURRENCE_ALREADY_LIVE' },
      { name: 'endOccurrence', row: date, refusal: 'OCCURRENCE_NOT_LIVE' },
      { name: 'reopenOccurrence', row: liveDate, refusal: 'OCCURRENCE_NOT_ENDED' },
    ] as const)(
      '$name answers 403 to a caller whose ceiling matches nothing, not $refusal (#1747)',
      async ({ name, row }) => {
        ceilingMatchesNothing(row());

        await expect(service[name]('event-1', 'occ-1')).rejects.toThrow(
          new ForbiddenException(t('common.forbidden.update')),
        );
        expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'occ-1', eventId: 'event-1', AND: [COND] } }),
        );
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      },
    );

    // An archived event is put away, so none of its dates goes live or ends,
    // and the archive answers before the date's state (#1747).
    it.each(actions)('$name refuses a date of an archived event with EVENT_ARCHIVED (#1747)', async ({ name, row }) => {
      dateIs(row());
      db.event.findUnique.mockResolvedValue({ archivedAt: at(-24) } as never);

      await expectRefused(() => service[name]('event-1', 'occ-1'), 'EVENT_ARCHIVED', {
        message: t('errors.event.archived'),
      });
      expect(db.event.findUnique).toHaveBeenCalledWith({ where: { id: 'event-1' }, select: { archivedAt: true } });
    });

    it('answers 403 before EVENT_ARCHIVED to a caller whose ceiling matches nothing (#1747)', async () => {
      ceilingMatchesNothing(date());
      db.event.findUnique.mockResolvedValue({ archivedAt: at(-24) } as never);

      await expect(service.openOccurrence('event-1', 'occ-1')).rejects.toThrow(
        new ForbiddenException(t('common.forbidden.update')),
      );
    });

    // The checks before the write passed, so a write that finds no row was
    // refused by its ceiling alone: 403, logged at debug (#238, #1747).
    it.each(actions)(
      "$name answers 403 when the write's ceiling refuses it, logged at debug (#1747)",
      async ({ name, row }) => {
        dateIs(row());
        db.eventOccurrence.update.mockRejectedValue(P2025());

        await expect(service[name]('event-1', 'occ-1')).rejects.toThrow(
          new ForbiddenException(t('common.forbidden.update')),
        );
        expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('the scoped write matched no row'));
        expect(errorLog).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      },
    );

    it.each(actions)(
      '$name logs an unexpected failure with its message and stack, and rethrows it (#1747)',
      async ({ name, row }) => {
        const failure = new Error('db down');
        dateIs(row());
        db.eventOccurrence.update.mockRejectedValue(failure);

        await expect(service[name]('event-1', 'occ-1')).rejects.toBe(failure);
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('db down'), failure.stack);
        expect(emitter.emit).not.toHaveBeenCalled();
      },
    );

    // One rule for the time a change works with: the time it took the event's
    // lock, which the domain event carries as `initiatedAt`. The date is
    // judged on it and stamped with it, so the stamp and the audit agree, and
    // no stamp is earlier than a change that committed while the lock waited
    // (#1747).
    it.each(actions)(
      '$name judges and stamps the date at the time it took the event’s lock, after the lock waited (#1747)',
      async ({ name, column, row }) => {
        const locked = new Date(NOW.getTime() + 30 * 60_000);
        dateIs(row());
        db.$queryRaw.mockImplementation((async (query: unknown) => {
          order.push(rawQueryText(query));
          jest.setSystemTime(locked);
          return [];
        }) as never);

        await service[name]('event-1', 'occ-1');

        const [{ data }] = db.eventOccurrence.update.mock.calls[0] as [{ data: Record<string, unknown> }];
        expect(data[column]).toEqual(locked);
        expect(emitter.emit.mock.calls[0][1].initiatedAt).toEqual(locked);
      },
    );

    // The race the rule closes: an end that waited on the lock while a host
    // reopened the date stamps its end after that reopening, never before
    // it, so the date doesn't read as ended before it was reopened (#1747).
    it('ends a date reopened while the end waited on the lock no earlier than the reopening (#1747)', async () => {
      const reopenedAt = new Date(NOW.getTime() + 10 * 60_000);
      const locked = new Date(NOW.getTime() + 11 * 60_000);
      dateIs(liveDate({ reopenedAt, reopenedById: 'user-host' }));
      db.$queryRaw.mockImplementation((async (query: unknown) => {
        order.push(rawQueryText(query));
        jest.setSystemTime(locked);
        return [];
      }) as never);

      const ended = await service.endOccurrence('event-1', 'occ-1');

      expect(ended.endedAt).toEqual(locked);
      expect(ended.endsAt).toEqual(locked);
      expect(ended.endedAt?.getTime()).toBeGreaterThan(reopenedAt.getTime());
    });

    // getActingUserId answers 403 for an actor with no user behind it.
    it.each(actions)(
      '$name stamps no user, and names none, when the actor is not a user (#1747)',
      async ({ name, row }) => {
        abilityService.getActingUserId.mockImplementation(() => {
          throw new ForbiddenException();
        });
        dateIs(row());

        await service[name]('event-1', 'occ-1');

        const [{ data }] = db.eventOccurrence.update.mock.calls[0] as [{ data: Record<string, unknown> }];
        expect(Object.entries(data).filter(([key]) => key.endsWith('ById') && data[key] !== null)).toEqual([]);
        expect(emitter.emit.mock.calls[0][1].actingUserId).toBeNull();
      },
    );
  });

  describe('openOccurrence', () => {
    it('opens a Confirmed date inside its window, stamping when and who, and answers it Live (#1747)', async () => {
      dateIs(date());

      const opened = await service.openOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { openedAt: NOW, openedById: MOCK_ACTING_USER_ID } }),
      );
      // The later of its scheduled end, in five hours, and twelve hours after
      // its start, in an hour: it went live before it started, so the hours
      // count from the start (#1747).
      expect(opened).toEqual(
        expect.objectContaining({ id: 'occ-1', liveState: 'Live', endsAt: at(13), openedAt: NOW }),
      );
    });

    // An event has no time zone (#980), so a date with no start has no window
    // around it, and opens whenever it is Confirmed (#1747).
    it('opens a Confirmed date with no start at any time (#1747)', async () => {
      dateIs(date({ startDate: null, endDate: null }));

      const opened = await service.openOccurrence('event-1', 'occ-1');

      expect(opened).toEqual(expect.objectContaining({ liveState: 'Live', endsAt: at(12) }));
    });

    // The date's status alone decides: a cancelled event's dates are already
    // Cancelled (#795, #1747).
    it.each([OccurrenceStatus.Proposed, OccurrenceStatus.Declined, OccurrenceStatus.Cancelled])(
      'refuses a %s date with OCCURRENCE_NOT_CONFIRMED, the status under `state` (#1747)',
      async (status) => {
        dateIs(date({ status }));

        await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_NOT_CONFIRMED', {
          state: status,
        });
      },
    );

    it('refuses a live date with OCCURRENCE_ALREADY_LIVE (#1747)', async () => {
      dateIs(liveDate());

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ALREADY_LIVE');
    });

    // Opening again would move when it went live; a reopening is its own
    // action, which starts the automatic end over (#1747).
    it('refuses a date a host ended with OCCURRENCE_ENDED (#1747)', async () => {
      dateIs(endedDate());

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED', {
        message: t('errors.occurrence.live.ended'),
      });
    });

    // Its window has closed too; the state answers first, so the host is told
    // to reopen it rather than that it is too late (#1747).
    it('refuses a date that ended on its own with OCCURRENCE_ENDED (#1747)', async () => {
      dateIs(liveDate({ startDate: at(-13), endDate: at(-12), openedAt: at(-13) }));

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED');
    });

    // It did go live, so "it can't go live" would be wrong: the end answers
    // before the status, in the words for a cancelled date, as a check-in's
    // refusal does (#1747).
    it('refuses a live date that was cancelled with OCCURRENCE_ENDED, in the words for a cancelled date (#1747)', async () => {
      dateIs(liveDate({ status: OccurrenceStatus.Cancelled, cancelledAt: at(-0.1) }));

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED', {
        message: t('errors.occurrence.live.ended_cancelled'),
      });
    });

    it('refuses a date before its window opens with OCCURRENCE_OPEN_TOO_EARLY and when it opens (#1747)', async () => {
      dateIs(date({ startDate: at(13), endDate: at(16) }));

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_OPEN_TOO_EARLY', {
        opensAt: at(1),
      });
    });

    it('refuses a date whose window has passed with OCCURRENCE_OPEN_TOO_LATE and when it closed (#1747)', async () => {
      dateIs(date({ startDate: at(-15), endDate: at(-13) }));

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_OPEN_TOO_LATE', {
        closesAt: at(-1),
      });
    });

    // The read before the lock names the date and nothing of its state; the
    // state is read under the lock, within the ceiling. A host's open that
    // landed first is what the second open meets, so it is refused rather
    // than moving when the date went live (#1747).
    it('judges the date only as it reads under the lock, refusing a second open (#1747)', async () => {
      dateIs(date());
      db.eventOccurrence.findUnique.mockImplementation((async (args: { where: object }) => {
        if (!('AND' in args.where)) {
          return { id: 'occ-1' };
        }

        order.push('locked date');
        return date({ openedAt: at(-0.01) });
      }) as never);

      await expectRefused(() => service.openOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ALREADY_LIVE');
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1' },
        select: { id: true },
      });
      expect(order.indexOf('locked date')).toBeGreaterThan(
        order.findIndex((step) => step.startsWith('SELECT id FROM events')),
      );
    });
  });

  describe('endOccurrence', () => {
    it('ends a live date, stamping when and who, and answers it Ended at that moment (#1747)', async () => {
      dateIs(liveDate());

      const ended = await service.endOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { endedAt: NOW, endedById: MOCK_ACTING_USER_ID } }),
      );
      expect(ended).toEqual(expect.objectContaining({ liveState: 'Ended', endsAt: NOW, endedAt: NOW }));
    });

    it('refuses a date nobody has opened with OCCURRENCE_NOT_LIVE (#1747)', async () => {
      dateIs(date());

      await expectRefused(() => service.endOccurrence('event-1', 'occ-1'), 'OCCURRENCE_NOT_LIVE');
    });

    it('refuses a date a host ended with OCCURRENCE_ENDED (#1747)', async () => {
      dateIs(endedDate());

      await expectRefused(() => service.endOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED');
    });

    // Nothing stamped its end, but it has ended all the same (#1747).
    it('refuses a date that ended on its own with OCCURRENCE_ENDED (#1747)', async () => {
      dateIs(liveDate({ startDate: at(-13), endDate: at(-12), openedAt: at(-13) }));

      await expectRefused(() => service.endOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED');
    });

    // A live date that was cancelled has ended, and can't be reopened, so the
    // message under the same code doesn't offer it (#1747).
    it('refuses a live date that was cancelled with OCCURRENCE_ENDED, without offering a reopening (#1747)', async () => {
      dateIs(liveDate({ status: OccurrenceStatus.Cancelled, cancelledAt: at(-0.1) }));

      await expectRefused(() => service.endOccurrence('event-1', 'occ-1'), 'OCCURRENCE_ENDED', {
        message: t('errors.occurrence.live.ended_cancelled'),
      });
    });
  });

  describe('reopenOccurrence', () => {
    // After a reopening the automatic end counts from the reopening alone,
    // not from the date's scheduled end (#1747).
    it('reopens an ended date, stamping when and who, clearing its end, and answers it Live for the setting’s hours (#1747)', async () => {
      dateIs(endedDate());

      const reopened = await service.reopenOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { reopenedAt: NOW, reopenedById: MOCK_ACTING_USER_ID, endedAt: null, endedById: null },
        }),
      );
      expect(reopened).toEqual(
        expect.objectContaining({ liveState: 'Live', endsAt: at(12), reopenedAt: NOW, endedAt: null }),
      );
    });

    it('reopens a date that ended on its own (#1747)', async () => {
      dateIs(liveDate({ startDate: at(-13), endDate: at(-12), openedAt: at(-13) }));

      const reopened = await service.reopenOccurrence('event-1', 'occ-1');

      expect(reopened).toEqual(expect.objectContaining({ liveState: 'Live', endsAt: at(12) }));
    });

    it('refuses a live date with OCCURRENCE_NOT_ENDED (#1747)', async () => {
      dateIs(liveDate());

      await expectRefused(() => service.reopenOccurrence('event-1', 'occ-1'), 'OCCURRENCE_NOT_ENDED');
    });

    it('refuses a date nobody has opened with OCCURRENCE_NOT_ENDED (#1747)', async () => {
      dateIs(date());

      await expectRefused(() => service.reopenOccurrence('event-1', 'occ-1'), 'OCCURRENCE_NOT_ENDED');
    });

    // A live date that is cancelled reads Ended from its cancel. Reopening it
    // would make a cancelled date live, so its status answers first (#1747).
    it('refuses a cancelled date that was live with OCCURRENCE_NOT_CONFIRMED (#1747)', async () => {
      dateIs(liveDate({ status: OccurrenceStatus.Cancelled, cancelledAt: at(-0.5) }));

      await expectRefused(() => service.reopenOccurrence('event-1', 'occ-1'), 'OCCURRENCE_NOT_CONFIRMED', {
        state: OccurrenceStatus.Cancelled,
      });
    });
  });
});
