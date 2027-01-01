import type { Event, EventAttendee, EventAvailabilityVote, EventOccurrence } from '@bge/database';
import {
  Action,
  AvailabilityResponse,
  EventParticipationStatus,
  EventSchedulingMode,
  liveEventWhere,
  OccurrenceStatus,
  Prisma,
  ResourceType,
  ScheduledGameRole,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { LineupRemovalReason } from '@bge/notifications-service';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createTestingModuleWithDb,
  makeEventAttendee,
  makeEventOccurrence,
  makeEventOccurrencePolicy,
  makeVoterRole,
  MOCK_ACTING_USER_ID,
  paginationQuery,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { isDeepStrictEqual } from 'node:util';
import { LINEUP_GAME_SNAPSHOT_SELECT, lineupStillAhead } from '../attendee/attendance';
import { LINEUP_GAME_SELECT } from '../lineup/lineup-game';
import { GameRemovedFromEventEvent } from '../nomination/events/nomination.events';
import { POLICY_VIEW_INCLUDE } from '../policy/policy-view';
import { OccurrenceEvents } from './constants';
import { EventOccurrenceService } from './event-occurrence.service';
import {
  AvailabilityVoteSubmittedEvent,
  OccurrenceAddedEvent,
  OccurrenceRemovedEvent,
  OccurrenceStatusChangedEvent,
  OccurrenceUpdatedEvent,
} from './events/occurrence.events';

const COND = { id: 'sentinel-condition' };

/** The event's row as the writes read it: neither cancelled nor archived unless a test says so (#956). */
const eventRow = (overrides: Partial<Event> = {}) =>
  ({
    id: 'event-1',
    householdId: null,
    schedulingMode: EventSchedulingMode.MultiDay,
    archivedAt: null,
    cancelledAt: null,
    ...overrides,
  }) as Event;

/** What the writes read to tell whether the event is cancelled or archived (#956). */
const EVENT_STATE_SELECT = { archivedAt: true, cancelledAt: true };

/**
 * A vote as the vote read selects it, with the occurrence it is matched back
 * to, cast by an attendee who is attending and whose event role holds the
 * availability vote, unless `attendee` says otherwise.
 */
const vote = (
  id: string,
  occurrenceId: string,
  attendee: {
    removedAt?: Date | null;
    role?: ReturnType<typeof makeVoterRole> | null;
    status?: EventParticipationStatus;
  } = {},
) => ({
  id,
  occurrenceId,
  attendeeId: `att-${id}`,
  response: AvailabilityResponse.Available,
  attendee: {
    userId: `user-${id}`,
    status: EventParticipationStatus.Attending,
    removedAt: null,
    role: makeVoterRole(),
    ...attendee,
  },
});

/**
 * What the attendee reads select to tell whether a voter's event role holds
 * the availability vote, live, not retired and not a denial (#759). Written out rather than
 * taken from `voterGrantSelect`, so the reads are checked against it.
 */
const AVAILABILITY_GRANT_SELECT = {
  userId: true,
  role: {
    select: {
      role: {
        select: {
          permissions: {
            where: {
              revokedAt: null,
              permission: { is: { slug: 'create:event_availability_vote', retiredAt: null, inverted: false } },
            },
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  },
};

/** A vote as the occurrence routes serve it: the voter's user alone, and whether the vote counts. */
const servedVote = (id: string, eligible = true) => ({
  id,
  attendeeId: `att-${id}`,
  response: AvailabilityResponse.Available,
  attendee: { userId: `user-${id}` },
  eligible,
});

/** A game as the game read selects it, with the occurrence it is matched back to. */
const game = (id: string, occurrenceId: string) => ({
  id,
  occurrenceId,
  platformGameId: `pg-${id}`,
  role: ScheduledGameRole.Primary,
  sortOrder: 0,
  notes: null,
  maxPlayTime: null,
  nominationId: null,
  addedById: 'att-host',
  platformGame: { id: `pg-${id}` },
  suppliedBy: { id: `list-${id}`, attendeeId: 'att-host' },
});

/** The attendee the supplier read names for every game above. */
const SUPPLIER = { id: 'att-host', status: EventParticipationStatus.Attending, guestName: null, user: null };

/** A game as the occurrence routes serve it (#799): the lineup shape, its occurrence kept and its supplier named. */
const servedGame = (id: string, occurrenceId: string) => ({
  ...game(id, occurrenceId),
  suppliedBy: { id: `list-${id}`, attendeeId: 'att-host', attendee: SUPPLIER },
});

describe('EventOccurrenceService', () => {
  let service: EventOccurrenceService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock };
  let compose: jest.SpyInstance;
  // The service's log lines by level: a refusal the route is specified to
  // give logs nothing at error level, and a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    emitter = { emit: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        EventOccurrenceService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the reads actually run.
        ScopeComposer,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    unwrapTransaction(db);
    service = ctx.module.get(EventOccurrenceService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    db.eventAvailabilityVote.findMany.mockResolvedValue([]);
    db.eventGame.findMany.mockResolvedValue([]);
    db.eventAttendee.findMany.mockResolvedValue([SUPPLIER] as never);
    // The event is live under each write's lock (#1065).
    db.event.count.mockResolvedValue(1);
    // The scheduling mode a new date reads under that lock (#796).
    db.event.findUniqueOrThrow.mockResolvedValue({ schedulingMode: EventSchedulingMode.MultiDay } as never);
    db.event.findUnique.mockResolvedValue(eventRow());
    db.$queryRaw.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.clearAllMocks();
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  /** Every read of the event finds it cancelled (#795). */
  const eventIsCancelled = () => db.event.findUnique.mockResolvedValue(eventRow({ cancelledAt: new Date() }));

  /**
   * The event reads as `stamp` leaves it only once the write has taken its
   * row lock: a cancel or an archive that committed while the write waited
   * (#956).
   */
  const eventChangesAtLock = (stamp: Partial<Event>) =>
    db.event.findUnique.mockImplementation((async () =>
      eventRow(db.$queryRaw.mock.calls.length > 0 ? stamp : {})) as never);

  /** When each read of whether the event is cancelled or archived ran, in call order. */
  const stateReads = () =>
    db.event.findUnique.mock.calls.flatMap(([args], index) =>
      isDeepStrictEqual(args.select, EVENT_STATE_SELECT) ? [db.event.findUnique.mock.invocationCallOrder[index]] : [],
    );

  describe('getOccurrences', () => {
    beforeEach(() => {
      db.eventOccurrence.findMany.mockResolvedValue([]);
      db.eventOccurrence.count.mockResolvedValue(0);
    });

    // #512. The `EventOccurrence` envelope fails with a 500 unless this read
    // composes. The rows do not change: the
    // path's event was already the filter, and the ceiling still clips it.
    it('asks the composer for its where clause, declaring the path event as its scope', async () => {
      db.event.count.mockResolvedValue(1);

      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: 'event-1' });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: 'event-1', AND: [COND] } }),
      );
    });

    it('throws NotFound when the event does not exist', async () => {
      db.event.count.mockResolvedValue(0);
      await expect(service.getOccurrences('missing', paginationQuery({ limit: 10 }))).rejects.toThrow(
        NotFoundException,
      );
    });

    // #372 paginates a read that used to return every occurrence of the event.
    it('takes one page rather than the whole event', async () => {
      db.event.count.mockResolvedValue(1);

      await service.getOccurrences('event-1', paginationQuery({ page: 2, limit: 5 }));

      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5, skip: 5 }));
    });

    /**
     * `sortOrder` is an `Int @default(0)`, so every occurrence nobody has
     * reordered shares a sort key. Paging a tie-less sort lets those rows drift
     * across page boundaries between requests, which is the defect page-based
     * paging turns from latent into visible.
     */
    it('breaks ties on id, so a shared sortOrder cannot drift across pages', async () => {
      db.event.count.mockResolvedValue(1);

      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
      );
    });

    // The policy ceiling's count joins the batch, so the page and the
    // ceiling that gates its policies are read from one snapshot (#1211).
    it("counts through the same event-scoped where as the rows, with the policy's ceiling, in one REPEATABLE READ transaction", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.count.mockResolvedValue(7);

      const page = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventOccurrence.count).toHaveBeenCalledWith({ where: { eventId: 'event-1', AND: [COND] } });
      expect(page).toEqual({ rows: [], total: 7 });

      // The fourth is the auto-end hours each row's live state is worked out
      // with (#1747).
      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(4);
      expect(db.eventPolicy.count).toHaveBeenCalledWith({ where: { eventId: 'event-1', AND: [COND] } });
      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });
  });

  describe('getOccurrence', () => {
    it('filters by read conditions', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.getOccurrence('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.read,
      );
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'occ-1', AND: [COND] }) }),
      );
    });

    it('throws NotFound when the occurrence is not visible', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.findUnique.mockResolvedValue(null);
      await expect(service.getOccurrence('event-1', 'occ-1')).rejects.toThrow(NotFoundException);
    });

    // The date and the policy ceiling that gates its policy are read from one
    // snapshot, as the page is (#1211).
    it("reads the date and the policy's ceiling in one REPEATABLE READ transaction", async () => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.getOccurrence('event-1', 'occ-1');

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(3);
      expect(db.eventPolicy.count).toHaveBeenCalledWith({ where: { eventId: 'event-1', AND: [COND] } });
      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // The state is worked out on read, from the row and the server's
    // auto-end hours, which the read takes in the same snapshot (#1747).
    it('serves an opened date as Live, ending at the later of its scheduled end and the auto-end hours after it opened (#1747)', async () => {
      const hour = 60 * 60 * 1000;
      const openedAt = new Date(Date.now() - hour);
      db.event.count.mockResolvedValue(1);
      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6 } as never);
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({
          id: 'occ-1',
          eventId: 'event-1',
          startDate: openedAt,
          endDate: new Date(openedAt.getTime() + 2 * hour),
          openedAt,
        }),
      );

      const detail = await service.getOccurrence('event-1', 'occ-1');

      expect(detail).toEqual(
        expect.objectContaining({ liveState: 'Live', endsAt: new Date(openedAt.getTime() + 6 * hour) }),
      );
    });

    it('serves a date nobody has opened as NotOpen, with no end (#1747)', async () => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      const detail = await service.getOccurrence('event-1', 'occ-1');

      expect(detail).toEqual(expect.objectContaining({ liveState: 'NotOpen', endsAt: null }));
    });
  });

  /**
   * #560. The occurrence reads embedded each occurrence's votes and games, so
   * both went to whoever could read the occurrence, a friend of the host or a
   * household guest included. Each vote names the attendee who cast it and
   * their user. Each is now a read of its own, with its type's ceiling in that
   * read's top-level `where`, the only place a deny-all ceiling is enforced
   * (#559).
   */
  describe('the votes and games on the occurrence reads', () => {
    beforeEach(() => {
      db.event.count.mockResolvedValue(1);
      db.eventOccurrence.findMany.mockResolvedValue([
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }),
        makeEventOccurrence({ id: 'occ-2', eventId: 'event-1' }),
      ]);
      db.eventOccurrence.count.mockResolvedValue(2);
    });

    it('takes the page and the occurrence by id with their policy alone embedded', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));
      await service.getOccurrence('event-1', 'occ-1');

      const include = { policy: { include: POLICY_VIEW_INCLUDE } };
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith(expect.objectContaining({ include }));
      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith(expect.objectContaining({ include }));
    });

    it("reads the page's votes as their own read, composed with the vote ceiling, in the order they were cast", async () => {
      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      const occurrenceId = { in: ['occ-1', 'occ-2'] };
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAvailabilityVote, Action.read, { occurrenceId });
      expect(db.eventAvailabilityVote.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { occurrenceId, AND: [COND] },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    });

    it("reads the page's games as their own read, composed with the event-game ceiling, in the host's order", async () => {
      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      const occurrenceId = { in: ['occ-1', 'occ-2'] };
      expect(compose).toHaveBeenCalledWith(ResourceType.EventGame, Action.read, { occurrenceId });
      expect(db.eventGame.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { occurrenceId, AND: [COND] },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        }),
      );
    });

    it('reads the votes and games of the one occurrence asked for by id', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.getOccurrence('event-1', 'occ-1');

      const where = { occurrenceId: { in: ['occ-1'] }, AND: [COND] };
      expect(db.eventAvailabilityVote.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.eventGame.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    });

    it('serves each vote and game under its occurrence, in the shape the embed had', async () => {
      db.eventAvailabilityVote.findMany.mockResolvedValue([vote('v1', 'occ-1'), vote('v2', 'occ-1')] as never);
      db.eventGame.findMany.mockResolvedValue([game('g1', 'occ-2')] as never);

      const { rows } = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(rows.map(({ id, availabilityVotes, games }) => ({ id, availabilityVotes, games }))).toEqual([
        {
          id: 'occ-1',
          availabilityVotes: [servedVote('v1'), servedVote('v2')],
          games: [],
        },
        {
          id: 'occ-2',
          availabilityVotes: [],
          games: [servedGame('g1', 'occ-2')],
        },
      ]);
    });

    it("serves each date's games in the lineup shape, occurrenceId kept, suppliers named (#799)", async () => {
      db.eventAvailabilityVote.findMany.mockResolvedValue([vote('v1', 'occ-1')] as never);
      db.eventGame.findMany.mockResolvedValue([game('g1', 'occ-1')] as never);

      const { rows } = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventGame.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: LINEUP_GAME_SELECT }));
      expect(rows[0].games).toEqual([servedGame('g1', 'occ-1')]);
      expect(rows[0].games[0].suppliedBy.attendee).toEqual(SUPPLIER);
      // The votes keep today's shape.
      expect(rows[0].availabilityVotes[0]).not.toHaveProperty('occurrenceId');
    });

    it("names the games' suppliers from one attendee read under the attendee ceiling (#799)", async () => {
      db.eventGame.findMany.mockResolvedValue([game('g1', 'occ-1'), game('g2', 'occ-2')] as never);

      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, { id: { in: ['att-host'] } });
      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
    });

    // A voter who left keeps their vote. It is served, marked as not
    // counting, and what marks it is not served.
    it('marks the vote of a voter who is not attending, or was removed, as not counting', async () => {
      db.eventAvailabilityVote.findMany.mockResolvedValue([
        vote('v1', 'occ-1'),
        vote('v2', 'occ-1', { status: EventParticipationStatus.NotAttending }),
        vote('v3', 'occ-1', { removedAt: new Date() }),
      ] as never);

      const { rows } = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(rows[0].availabilityVotes).toEqual([servedVote('v1'), servedVote('v2', false), servedVote('v3', false)]);
      expect(db.eventAvailabilityVote.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            attendee: { select: { status: true, removedAt: true, ...AVAILABILITY_GRANT_SELECT } },
          }),
        }),
      );
    });

    // #759: the same mark the availability summary gives. A vote cast under a
    // role that has since lost the availability vote, such as a participant
    // added back as a spectator, is served and marked as not counting.
    it('marks the vote of a voter whose event role does not hold the availability vote as not counting (#759)', async () => {
      db.eventAvailabilityVote.findMany.mockResolvedValue([
        vote('v1', 'occ-1'),
        vote('v2', 'occ-1', { role: makeVoterRole(false) }),
        vote('v3', 'occ-1', { role: null }),
      ] as never);

      const { rows } = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(rows[0].availabilityVotes).toEqual([servedVote('v1'), servedVote('v2', false), servedVote('v3', false)]);
    });

    it('reads no votes or games for an empty page', async () => {
      db.eventOccurrence.findMany.mockResolvedValue([]);

      await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));

      expect(db.eventAvailabilityVote.findMany).not.toHaveBeenCalled();
      expect(db.eventGame.findMany).not.toHaveBeenCalled();
    });
  });

  /**
   * The writes answered with the votes and games embedded, so a caller who can
   * write an occurrence but not read its votes, an API key or a plugin granted
   * the write alone, got every voter. They answer through the same reads as
   * the read routes, under the same ceilings. The create reads for neither: a
   * new occurrence has none, and a read after its commit could only fail a
   * create that happened. The rest read before they write, so a failed read
   * leaves nothing written and emits nothing.
   */
  describe('the votes and games on the occurrence writes', () => {
    const writes = [
      { name: 'addOccurrence', op: 'create', status: OccurrenceStatus.Proposed },
      { name: 'updateOccurrence', op: 'update', status: OccurrenceStatus.Proposed },
      { name: 'confirmOccurrence', op: 'update', status: OccurrenceStatus.Proposed },
      { name: 'declineOccurrence', op: 'update', status: OccurrenceStatus.Proposed },
      { name: 'cancelOccurrence', op: 'update', status: OccurrenceStatus.Confirmed },
      { name: 'removeOccurrence', op: 'delete', status: OccurrenceStatus.Proposed },
    ] as const;

    const answeredThroughReads = writes.filter(({ name }) => name !== 'addOccurrence');

    const run = (name: (typeof writes)[number]['name']) => {
      switch (name) {
        case 'addOccurrence':
          return service.addOccurrence('event-1', { label: 'Day 1' });
        case 'updateOccurrence':
          return service.updateOccurrence('event-1', 'occ-1', { label: 'New' });
        default:
          return service[name]('event-1', 'occ-1');
      }
    };

    beforeEach(() => {
      const row = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' });
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventOccurrence.create.mockResolvedValue(row);
      db.eventOccurrence.update.mockResolvedValue(row);
      db.eventOccurrence.delete.mockResolvedValue(row);
      db.eventAvailabilityVote.findMany.mockResolvedValue([vote('v1', 'occ-1')] as never);
      // The answer's read finds the game. A date write's read after the
      // write, for the games nobody is bringing, finds none.
      db.eventGame.findMany.mockImplementation(((args: { where: object }) =>
        Promise.resolve('suppliedBy' in args.where ? [] : [game('g1', 'occ-1')])) as never);
    });

    it.each(answeredThroughReads)(
      '$name embeds the policy alone in its write (#1211)',
      async ({ name, op, status }) => {
        db.eventOccurrence.findUnique.mockResolvedValue(
          makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status, startDate: null, endDate: null }),
        );

        await run(name);

        expect(db.eventOccurrence[op]).toHaveBeenCalledWith(
          expect.objectContaining({ include: { policy: { include: POLICY_VIEW_INCLUDE } } }),
        );
      },
    );

    // A new date has no policy row, so its answer's `policy` is `null` with no read (#1211).
    it('addOccurrence embeds nothing, and answers with a null policy (#1211)', async () => {
      const answer = await service.addOccurrence('event-1', { label: 'Day 1' });

      expect(db.eventOccurrence.create).toHaveBeenCalledWith(
        expect.not.objectContaining({ include: expect.anything() }),
      );
      expect(answer.policy).toBeNull();
    });

    it.each(answeredThroughReads)(
      '$name answers with the votes and games read under their own ceilings',
      async ({ name, status }) => {
        db.eventOccurrence.findUnique.mockResolvedValue(
          makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status, startDate: null, endDate: null }),
        );

        const answer = await run(name);

        const occurrenceId = { in: ['occ-1'] };
        expect(compose).toHaveBeenCalledWith(ResourceType.EventAvailabilityVote, Action.read, { occurrenceId });
        expect(compose).toHaveBeenCalledWith(ResourceType.EventGame, Action.read, { occurrenceId });
        expect(answer).toEqual(
          expect.objectContaining({
            id: 'occ-1',
            availabilityVotes: [servedVote('v1')],
            games: [servedGame('g1', 'occ-1')],
          }),
        );
      },
    );

    it('addOccurrence answers with no votes or games, and reads for neither', async () => {
      const answer = await service.addOccurrence('event-1', { label: 'Day 1' });

      expect(db.eventAvailabilityVote.findMany).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalledWith(ResourceType.EventGame, Action.read, expect.anything());
      expect(answer).toEqual(expect.objectContaining({ id: 'occ-1', availabilityVotes: [], games: [] }));
    });

    it.each(answeredThroughReads)('$name reads the votes and games before it writes', async ({ name, op, status }) => {
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status, startDate: null, endDate: null }),
      );

      await run(name);

      const [written] = db.eventOccurrence[op].mock.invocationCallOrder;
      expect(db.eventAvailabilityVote.findMany.mock.invocationCallOrder[0]).toBeLessThan(written);
      expect(db.eventGame.findMany.mock.invocationCallOrder[0]).toBeLessThan(written);
    });

    it.each(answeredThroughReads)(
      '$name writes nothing and emits nothing when a read fails',
      async ({ name, op, status }) => {
        db.eventOccurrence.findUnique.mockResolvedValue(
          makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status, startDate: null, endDate: null }),
        );
        db.eventGame.findMany.mockRejectedValue(new Error('connection lost'));

        await expect(run(name)).rejects.toThrow('connection lost');

        expect(db.eventOccurrence[op]).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      },
    );
  });

  /**
   * #1747. A write answers with the date's live state, worked out from the row
   * it wrote on the clock it read in its transaction, so the answer agrees
   * with a read made just after.
   */
  describe('the live state on the occurrence writes (#1747)', () => {
    const hour = 60 * 60 * 1000;

    beforeEach(() => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6 } as never);
    });

    it('answers a new date as not open, with no end, on the server setting (#1747)', async () => {
      db.eventOccurrence.create.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      const added = await service.addOccurrence('event-1', { label: 'Day 1' });

      expect(added).toEqual(expect.objectContaining({ liveState: 'NotOpen', endsAt: null }));
      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
    });

    // Moving a live date's end later moves when it ends.
    it('answers an edit of a live date with the live state of the row as written (#1747)', async () => {
      const openedAt = new Date(Date.now() - hour);
      const before = makeEventOccurrence({
        id: 'occ-1',
        eventId: 'event-1',
        startDate: openedAt,
        endDate: new Date(openedAt.getTime() + 2 * hour),
        openedAt,
      });
      const endDate = new Date(openedAt.getTime() + 10 * hour);
      db.eventOccurrence.findUnique.mockResolvedValue(before);
      db.eventOccurrence.update.mockResolvedValue({ ...before, endDate, policy: null } as never);

      const updated = await service.updateOccurrence('event-1', 'occ-1', { endDate });

      expect(updated).toEqual(expect.objectContaining({ liveState: 'Live', endsAt: endDate }));
    });

    // A live date that is cancelled reads as ended from its cancel, so what
    // happened at it stays readable.
    it('answers a cancel of a live date as ended at its cancel (#1747)', async () => {
      const openedAt = new Date(Date.now() - hour);
      const cancelledAt = new Date();
      const live = makeEventOccurrence({
        id: 'occ-1',
        eventId: 'event-1',
        status: OccurrenceStatus.Confirmed,
        startDate: openedAt,
        endDate: new Date(openedAt.getTime() + 2 * hour),
        openedAt,
      });
      db.eventOccurrence.findUnique.mockResolvedValue(live);
      db.eventOccurrence.update.mockResolvedValue({
        ...live,
        status: OccurrenceStatus.Cancelled,
        cancelledAt,
        policy: null,
      } as never);

      const cancelled = await service.cancelOccurrence('event-1', 'occ-1');

      expect(cancelled).toEqual(expect.objectContaining({ liveState: 'Ended', endsAt: cancelledAt }));
    });
  });

  /**
   * #1211. A date's own policy is the event's with overrides and has no read
   * permission of its own, so every route that serves one is under the
   * `read:event_policy` ceiling: a caller who cannot read the event's policy
   * gets `null` for it, and a write that lands still answers.
   */
  describe("a date's policy on the occurrence routes (#1211)", () => {
    const joinRows = (policy: object) => ({
      ...policy,
      allowedPlatformTypes: [],
      allowedPlatforms: [{ platformId: 'plat-1' }],
      allowedCategories: [],
    });
    const dayPolicy = makeEventOccurrencePolicy('occ-1', { maxAttendees: 5, platformsUnrestricted: true });
    const servedPolicy = {
      ...dayPolicy,
      allowedPlatformTypes: [],
      allowedPlatformIds: ['plat-1'],
      allowedCategoryIds: [],
    };
    const row = (status: OccurrenceStatus = OccurrenceStatus.Proposed) =>
      ({
        ...makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status, startDate: null, endDate: null }),
        policy: joinRows(dayPolicy),
      }) as never;

    const canReadPolicy = (can: boolean) => {
      db.eventPolicy.count.mockResolvedValue(can ? 1 : 0);
    };

    beforeEach(() => {
      db.event.count.mockResolvedValue(1);
    });

    it("serves each date's policy only to a reader of the event's policy (#1211)", async () => {
      db.eventOccurrence.findMany.mockResolvedValue([row()]);
      db.eventOccurrence.count.mockResolvedValue(1);

      canReadPolicy(true);
      const served = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));
      expect(served.rows[0].policy).toEqual(servedPolicy);
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read);
      expect(db.eventPolicy.count).toHaveBeenCalledTimes(1);
      expect(db.eventPolicy.count).toHaveBeenCalledWith({ where: { eventId: 'event-1', AND: [COND] } });

      canReadPolicy(false);
      const clipped = await service.getOccurrences('event-1', paginationQuery({ limit: 10 }));
      expect(clipped.rows[0].policy).toBeNull();
    });

    it("serves a date's policy on getOccurrence only to a reader of the event's policy (#1211)", async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(row());

      canReadPolicy(true);
      await expect(service.getOccurrence('event-1', 'occ-1')).resolves.toEqual(
        expect.objectContaining({ policy: servedPolicy }),
      );

      canReadPolicy(false);
      await expect(service.getOccurrence('event-1', 'occ-1')).resolves.toEqual(
        expect.objectContaining({ policy: null }),
      );
    });

    it("serves null for a date with no policy row, to a reader of the event's policy too (#1211)", async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
      canReadPolicy(true);

      await expect(service.getOccurrence('event-1', 'occ-1')).resolves.toEqual(
        expect.objectContaining({ policy: null }),
      );
    });

    describe.each([
      ['updateOccurrence', OccurrenceStatus.Proposed, 'update'],
      ['removeOccurrence', OccurrenceStatus.Proposed, 'delete'],
      ['confirmOccurrence', OccurrenceStatus.Proposed, 'update'],
      ['declineOccurrence', OccurrenceStatus.Proposed, 'update'],
      ['cancelOccurrence', OccurrenceStatus.Confirmed, 'update'],
    ] as const)('%s', (name, status, op) => {
      beforeEach(() => {
        db.eventOccurrence.findUnique.mockResolvedValue(row(status));
        db.eventOccurrence[op].mockResolvedValue(row(status));
      });

      const run = () =>
        name === 'updateOccurrence'
          ? service.updateOccurrence('event-1', 'occ-1', { label: 'New' })
          : service[name]('event-1', 'occ-1');

      it("answers with the date's policy for a reader of the event's policy (#1211)", async () => {
        canReadPolicy(true);

        await expect(run()).resolves.toEqual(expect.objectContaining({ policy: servedPolicy }));
      });

      // Under the lock, an event made private meanwhile can't be answered
      // with the date's policy on a ceiling read before it was (#1211).
      it("reads the ceiling under the event's lock, before it writes (#1211)", async () => {
        canReadPolicy(true);

        await run();

        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.eventPolicy.count.mock.invocationCallOrder[0]);
        expect(db.eventPolicy.count.mock.invocationCallOrder[0]).toBeLessThan(
          db.eventOccurrence[op].mock.invocationCallOrder[0],
        );
      });

      it('writes nothing and emits nothing when the ceiling read fails (#1211)', async () => {
        db.eventPolicy.count.mockRejectedValue(new Error('connection lost'));

        await expect(run()).rejects.toThrow('connection lost');

        expect(db.eventOccurrence[op]).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it("answers with a null policy once the write lands, for a caller who cannot read the event's policy (#1211)", async () => {
        canReadPolicy(false);

        await expect(run()).resolves.toEqual(expect.objectContaining({ policy: null }));
        expect(db.eventOccurrence[op]).toHaveBeenCalled();
      });
    });
  });

  describe('addOccurrence', () => {
    it('emits an OccurrenceAddedEvent with the created row snapshot', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventOccurrence.create.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'Day 1', status: OccurrenceStatus.Confirmed }),
      );

      await service.addOccurrence('event-1', { label: 'Day 1' });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(OccurrenceAddedEvent.eventName);
      expect(emitted).toBeInstanceOf(OccurrenceAddedEvent);
      expect(emitted.action).toBe('create');
      expect(emitted.subjectId).toBe('occ-1');
      expect(emitted.before).toBeNull();
      expect(emitted.after).toEqual(
        expect.objectContaining({
          id: 'occ-1',
          eventId: 'event-1',
          label: 'Day 1',
          status: OccurrenceStatus.Confirmed,
        }),
      );
    });

    // The route's policy check judges a create by type alone, so the service
    // checks the row it is about to write: the event named in the path, and
    // that event's household for the household-bound grants.
    it('checks the create against the occurrence it is about to write', async () => {
      db.event.findUnique.mockResolvedValue(eventRow({ householdId: 'hh-1' }));
      db.eventOccurrence.create.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.addOccurrence('event-1', { label: 'Day 1' });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.EventOccurrence, {
        eventId: 'event-1',
        event: { householdId: 'hh-1' },
      });
    });

    it('refuses before writing when the instance check denies', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.addOccurrence('event-1', { label: 'Day 1' })).rejects.toThrow(ForbiddenException);
      expect(db.eventOccurrence.create).not.toHaveBeenCalled();
    });

    // Read inside the date write, after its row lock: a cancel and an archive
    // hold the same row, so whichever comes second sees the first.
    it('reads whether the event is cancelled or archived inside the date write, after its lock and before the create (#795, #956)', async () => {
      db.eventOccurrence.create.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.addOccurrence('event-1', { label: 'Day 1' });

      expect(rawQueryText(db.$queryRaw.mock.calls[0][0])).toMatch(/FOR NO KEY UPDATE$/);
      const [read, ...rest] = stateReads();
      expect(rest).toEqual([]);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(read);
      expect(read).toBeLessThan(db.eventOccurrence.create.mock.invocationCallOrder[0]);
    });

    // A PATCH that switches the event to Fixed holds the same lock, so a mode
    // read before the lock can be stale by the time the lock is granted.
    it('reads the scheduling mode under the event lock, so a concurrent switch to Fixed is seen (#796)', async () => {
      const order: string[] = [];
      db.$queryRaw.mockImplementation(((query: unknown) => {
        order.push(/FOR NO KEY UPDATE$/.test(rawQueryText(query)) ? 'lock' : 'other-raw');
        return Promise.resolve([]);
      }) as never);
      // The read before the lock finds MultiDay; the one under it finds the
      // switch that committed meanwhile.
      db.event.findUnique.mockImplementationOnce((() => {
        order.push('mode-before-lock');
        return Promise.resolve({ id: 'event-1', householdId: null });
      }) as never);
      db.event.findUniqueOrThrow.mockImplementationOnce((() => {
        order.push('mode-under-lock');
        return Promise.resolve({ schedulingMode: EventSchedulingMode.Fixed });
      }) as never);
      db.eventOccurrence.count.mockResolvedValue(1);

      const rejection: unknown = await service.addOccurrence('event-1', { label: 'Day 2' }).catch((e: unknown) => e);

      expect(order.filter((label) => label !== 'other-raw')).toEqual(['mode-before-lock', 'lock', 'mode-under-lock']);
      expect(db.event.findUniqueOrThrow).toHaveBeenLastCalledWith({
        where: { id: 'event-1' },
        select: { schedulingMode: true },
      });
      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect((rejection as CodedHttpException).getResponse()).toMatchObject({
        code: 'OCCURRENCE_FIXED_MODE_HAS_DATE',
        message: t('errors.occurrence.fixed_mode_single'),
      });
      expect(db.eventOccurrence.create).not.toHaveBeenCalled();
    });

    it("counts only dates in play toward a Fixed event's one date, so a cancelled or declined one leaves room (#966)", async () => {
      db.event.findUnique.mockResolvedValue(eventRow({ schedulingMode: EventSchedulingMode.Fixed }));
      db.event.findUniqueOrThrow.mockResolvedValue({ schedulingMode: EventSchedulingMode.Fixed } as never);
      db.eventOccurrence.count.mockResolvedValue(0);
      db.eventOccurrence.create.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.addOccurrence('event-1', { startDate: new Date() } as never);

      expect(db.eventOccurrence.count).toHaveBeenCalledWith({
        where: { eventId: 'event-1', status: { in: [OccurrenceStatus.Proposed, OccurrenceStatus.Confirmed] } },
      });
      expect(db.eventOccurrence.create).toHaveBeenCalled();
    });

    it('refuses a new date on a cancelled event with 400, writing nothing (#795)', async () => {
      db.event.findUnique.mockResolvedValue(eventRow());
      eventIsCancelled();

      const rejection: unknown = await service.addOccurrence('event-1', { label: 'Day 1' }).catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect(rejection).toMatchObject({ status: Http.BadRequest, code: 'EVENT_CANCELLED' });
      expect(db.eventOccurrence.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  // Counted inside the date write, under its row lock, so two adds can't both
  // take the last place (#1935).
  describe("addOccurrence against the event's date limit (#1935)", () => {
    const add = () => service.addOccurrence('event-1', { label: 'Day 101' }).catch((error: unknown) => error);

    beforeEach(() => {
      db.event.findUnique.mockResolvedValue(eventRow());
      db.eventOccurrence.create.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
    });

    it('refuses a date past the limit, writing nothing', async () => {
      db.eventOccurrence.count.mockResolvedValue(100);

      await expect(add()).resolves.toMatchObject({ code: 'EVENT_DATE_LIMIT_REACHED' });
      expect(db.eventOccurrence.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('counts after the lock and before the create', async () => {
      db.eventOccurrence.count.mockResolvedValue(99);

      await add();

      const counted = db.eventOccurrence.count.mock.invocationCallOrder[0];
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(counted);
      expect(counted).toBeLessThan(db.eventOccurrence.create.mock.invocationCallOrder[0]);
    });

    it('answers for a cancelled event before the limit', async () => {
      db.eventOccurrence.count.mockResolvedValue(100);
      eventIsCancelled();

      const rejection = await add();

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect(rejection).toMatchObject({ code: 'EVENT_CANCELLED' });
    });

    // The other refusal says to cancel the date it has and add the new one. At
    // the limit that add is refused too, once the attendees have been told.
    it("answers for the limit before a Fixed event's one date", async () => {
      db.event.findUniqueOrThrow.mockResolvedValue({ schedulingMode: EventSchedulingMode.Fixed } as never);
      db.eventOccurrence.count.mockResolvedValue(100);

      await expect(add()).resolves.toMatchObject({ code: 'EVENT_DATE_LIMIT_REACHED' });
    });
  });

  describe('updateOccurrence', () => {
    const recordNotFound = () =>
      new Prisma.PrismaClientKnownRequestError('No record was found', { code: 'P2025', clientVersion: 'test' });

    it('filters by UPDATE conditions on the label the patch sends (tightened from read, #979)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.updateOccurrence('event-1', 'occ-1', { label: 'x' });

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'label',
      );
      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'occ-1', AND: [COND] }) }),
      );
    });

    it('builds the write ceiling from each field the patch sends (#979)', async () => {
      const labelCondition = { id: 'label-condition' };
      const startDateCondition = { id: 'start-date-condition' };
      abilityService.getCurrentResourceConditions.mockImplementation((_type, _action, field) =>
        field === 'label' ? [labelCondition] : field === 'startDate' ? [startDateCondition] : [COND],
      );
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.updateOccurrence('event-1', 'occ-1', { label: 'x', startDate: new Date('2031-01-01') });

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'label',
      );
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'startDate',
      );
      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ AND: [labelCondition, startDateCondition] }),
        }),
      );
    });

    // Every edit field is bound to the same permissions, so a patch sending
    // five fields would otherwise put the same clause in the WHERE five times.
    it('keeps each ceiling clause once when the fields share their permissions (#979)', async () => {
      const keyCondition = { id: 'key-condition' };
      abilityService.getCurrentResourceConditions.mockImplementation(() => [{ id: 'session-condition' }, keyCondition]);
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.updateOccurrence('event-1', 'occ-1', { label: 'x', location: 'y', sortOrder: 2 });

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ AND: [{ id: 'session-condition' }, keyCondition] }),
        }),
      );
    });

    it('emits an OccurrenceUpdatedEvent carrying the changed subset', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'Old' }),
      );
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'New' }),
      );

      await service.updateOccurrence('event-1', 'occ-1', { label: 'New' });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(OccurrenceUpdatedEvent.eventName);
      expect(emitted).toBeInstanceOf(OccurrenceUpdatedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.subjectId).toBe('occ-1');
      expect(emitted.before).toEqual({ id: 'occ-1', label: 'Old' });
      expect(emitted.after).toEqual({ id: 'occ-1', label: 'New' });
    });

    it('writes no audit event when the patch re-sends stored values (#728)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'Same', location: 'Hall' }),
      );
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'Same', location: 'Hall' }),
      );

      await service.updateOccurrence('event-1', 'occ-1', { label: 'Same', location: 'Hall' });

      expect(emitter.emit).not.toHaveBeenCalledWith(OccurrenceUpdatedEvent.eventName, expect.anything());
    });

    it('audits only the changed column when one of two sent changed (#728)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'Old', location: 'Hall' }),
      );
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', label: 'New', location: 'Hall' }),
      );

      await service.updateOccurrence('event-1', 'occ-1', { label: 'New', location: 'Hall' });

      const [, emitted] = emitter.emit.mock.calls.find(([name]) => name === OccurrenceUpdatedEvent.eventName) ?? [];
      expect(Object.keys(emitted.before)).toEqual(['id', 'label']);
      expect(Object.keys(emitted.after)).toEqual(['id', 'label']);
    });

    // Whether anything changed is judged against the row read under the
    // event's lock, the state the write replaces. The read before the lock
    // can be stale: another write to the date may land between the two (#728).
    describe('a write that landed between the read before the lock and the one under it (#728)', () => {
      const beforeLockThenLocked = (beforeLock: string, locked: string) =>
        db.eventOccurrence.findUnique
          .mockResolvedValueOnce(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', location: beforeLock }))
          .mockResolvedValueOnce(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', location: locked }))
          // The ceiling's read, which finds the date.
          .mockResolvedValueOnce({ id: 'occ-1' } as EventOccurrence);

      it('audits a change from the locked value, though the read before the lock matched the patch (#728)', async () => {
        beforeLockThenLocked('Hall', 'Garden');
        db.eventOccurrence.update.mockResolvedValue(
          makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', location: 'Hall' }),
        );

        await service.updateOccurrence('event-1', 'occ-1', { location: 'Hall' });

        const [, emitted] = emitter.emit.mock.calls.find(([name]) => name === OccurrenceUpdatedEvent.eventName) ?? [];
        expect(emitted?.before).toEqual({ id: 'occ-1', location: 'Garden' });
        expect(emitted?.after).toEqual({ id: 'occ-1', location: 'Hall' });
      });

      it('audits nothing when the locked row already holds the patch, though the read before the lock did not (#728)', async () => {
        beforeLockThenLocked('Hall', 'Garden');
        db.eventOccurrence.update.mockResolvedValue(
          makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', location: 'Garden' }),
        );

        await service.updateOccurrence('event-1', 'occ-1', { location: 'Garden' });

        expect(emitter.emit).not.toHaveBeenCalledWith(OccurrenceUpdatedEvent.eventName, expect.anything());
      });
    });

    // A new start or end could make an ended date live again with no
    // reopening on the record, so an ended date refuses one (#1747).
    describe('a date that has ended (#1747)', () => {
      const HOUR = 60 * 60 * 1000;
      const ended = () =>
        makeEventOccurrence({
          id: 'occ-1',
          eventId: 'event-1',
          startDate: new Date(Date.now() - 20 * HOUR),
          endDate: new Date(Date.now() - 16 * HOUR),
          openedAt: new Date(Date.now() - 20 * HOUR),
          endedAt: new Date(Date.now() - 15 * HOUR),
        });

      it('refuses moving its end with OCCURRENCE_ENDED, and writes nothing (#1747)', async () => {
        db.eventOccurrence.findUnique.mockResolvedValue(ended());

        const rejection: unknown = await service
          .updateOccurrence('event-1', 'occ-1', { endDate: new Date(Date.now() + 24 * HOUR) })
          .catch((e: unknown) => e);

        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({ code: 'OCCURRENCE_ENDED' });
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      });

      // The grant is checked first, so a caller who may not edit the date
      // learns nothing of its state.
      it('answers 403 before the state to a caller whose grant does not cover the date (#1747)', async () => {
        db.eventOccurrence.findUnique
          .mockResolvedValueOnce(ended())
          .mockResolvedValueOnce(ended())
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'occ-1' } as EventOccurrence);

        await expect(
          service.updateOccurrence('event-1', 'occ-1', { startDate: new Date(Date.now() + 24 * HOUR) }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      });

      it('takes a change that leaves its times as they are (#1747)', async () => {
        const row = ended();
        db.eventOccurrence.findUnique.mockResolvedValue(row);
        db.eventOccurrence.update.mockResolvedValue({ ...row, label: 'Recap', policy: null } as never);

        await service.updateOccurrence('event-1', 'occ-1', {
          label: 'Recap',
          startDate: row.startDate ?? undefined,
          endDate: row.endDate ?? undefined,
        });

        expect(db.eventOccurrence.update).toHaveBeenCalled();
      });
    });

    it('answers 404 when the date is gone by the time the lock is held (#1064)', async () => {
      // The first read finds the date; the one under the event's lock finds
      // it removed, and the update would match nothing, which alone reads as
      // a refusal (403).
      db.eventOccurrence.findUnique
        .mockResolvedValueOnce(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }))
        .mockResolvedValueOnce(null);
      db.eventOccurrence.update.mockRejectedValue(recordNotFound());

      await expect(service.updateOccurrence('event-1', 'occ-1', { label: 'x' })).rejects.toThrow(NotFoundException);

      // The read under the lock is the whole row, the state the audit is
      // judged against (#728); the one before it needs only the id.
      expect(db.eventOccurrence.findUnique.mock.calls).toEqual([
        [{ where: { id: 'occ-1', eventId: 'event-1' }, select: { id: true } }],
        [{ where: { id: 'occ-1', eventId: 'event-1' } }],
      ]);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.eventOccurrence.findUnique.mock.invocationCallOrder[1],
      );
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // The 404 it raised is the route's answer, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still answers 403 when the update conditions refuse the write after the locked read, logged at debug (#1064, #238)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
      db.eventOccurrence.update.mockRejectedValue(recordNotFound());

      await expect(service.updateOccurrence('event-1', 'occ-1', { label: 'x' })).rejects.toThrow(
        new ForbiddenException(t('common.forbidden.update')),
      );
      expect(debugLog).toHaveBeenCalledWith(
        'Updating occurrence occ-1 for event event-1: the scoped write matched no row',
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
      const failure = new Error('db down');
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
      db.eventOccurrence.update.mockRejectedValue(failure);

      await expect(service.updateOccurrence('event-1', 'occ-1', { label: 'x' })).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        'Error updating occurrence occ-1 for event event-1: db down',
        failure.stack,
      );
    });

    // Only a client error is a refusal: a 5xx `HttpException` is a server
    // failure, and still gets the error log (#238).
    it('logs a 5xx HttpException as a failure', async () => {
      const failure = new InternalServerErrorException();
      db.eventOccurrence.findUnique.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
      db.eventOccurrence.update.mockRejectedValue(failure);

      await expect(service.updateOccurrence('event-1', 'occ-1', { label: 'x' })).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        `Error updating occurrence occ-1 for event event-1: ${failure.message}`,
        failure.stack,
      );
    });

    it('rejects an empty patch', async () => {
      await expect(service.updateOccurrence('event-1', 'occ-1', {})).rejects.toThrow(BadRequestException);
    });
  });

  describe('removeOccurrence', () => {
    /**
     * The date's reads by id: the one within the delete conditions, under the
     * lock, finds `withinCeiling`; the rest (the one before the lock, and the
     * one that tells a date outside the ceiling from one gone) find `row`.
     */
    const readsOfDate = (withinCeiling: object | null, row: object | null = { id: 'occ-1' }) =>
      db.eventOccurrence.findUnique.mockImplementation((async ({ where }: { where: object }) =>
        'AND' in where ? withinCeiling : row) as never);

    beforeEach(() => {
      readsOfDate({ status: OccurrenceStatus.Proposed });
    });

    it('filters by DELETE conditions', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      db.eventOccurrence.delete.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.removeOccurrence('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.delete,
      );
    });

    it('emits the removal with the date as it stood, after the delete (#677)', async () => {
      const row = makeEventOccurrence({
        id: 'occ-1',
        eventId: 'event-1',
        label: 'Saturday',
        startDate: new Date('2026-12-05T18:00:00Z'),
        endDate: new Date('2026-12-05T22:00:00Z'),
        status: OccurrenceStatus.Proposed,
      });
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      let deletedAt = 0;
      let removalEmittedBeforeDelete = false;
      db.eventOccurrence.delete.mockImplementation((() => {
        deletedAt = Date.now();
        removalEmittedBeforeDelete = emitter.emit.mock.calls.some(
          ([name]) => name === OccurrenceEvents.OccurrenceRemoved,
        );
        return Promise.resolve(row);
      }) as never);

      await service.removeOccurrence('event-1', 'occ-1');

      const removals = emitter.emit.mock.calls.filter(([name]) => name === OccurrenceEvents.OccurrenceRemoved);
      expect(removals).toHaveLength(1);
      const [, emitted] = removals[0];
      expect(emitted).toBeInstanceOf(OccurrenceRemovedEvent);
      expect(emitted.before).toEqual({
        id: 'occ-1',
        eventId: 'event-1',
        label: 'Saturday',
        startDate: row.startDate,
        endDate: row.endDate,
        status: OccurrenceStatus.Proposed,
      });
      expect(emitted.after).toBeNull();
      expect(emitted.subjectId).toBe('occ-1');
      expect(emitted.initiatedAt).toBeInstanceOf(Date);
      expect(emitted.initiatedAt.getTime()).toBeLessThanOrEqual(deletedAt);
      // Emitted after the delete returned.
      expect(removalEmittedBeforeDelete).toBe(false);
    });

    it('refuses a Confirmed date 400 and removes nothing (#677)', async () => {
      readsOfDate({ status: OccurrenceStatus.Confirmed });

      await expect(service.removeOccurrence('event-1', 'occ-1')).rejects.toThrow(BadRequestException);

      expect(db.eventOccurrence.delete).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('reads the status under the lock, with the delete conditions (#677)', async () => {
      db.eventOccurrence.delete.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.removeOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
        where: { id: 'occ-1', eventId: 'event-1', AND: [COND] },
        select: { status: true },
      });
      const ceiled = db.eventOccurrence.findUnique.mock.calls.findIndex(([args]) => 'AND' in args.where);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.eventOccurrence.findUnique.mock.invocationCallOrder[ceiled],
      );
    });

    it('answers 404 when the date is gone by the time the lock is held (#1064)', async () => {
      // Found before the lock, and by neither read under it.
      readsOfDate(null, null);
      db.eventOccurrence.findUnique.mockResolvedValueOnce({ id: 'occ-1' } as EventOccurrence);

      await expect(service.removeOccurrence('event-1', 'occ-1')).rejects.toThrow(NotFoundException);

      expect(db.eventOccurrence.delete).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("answers 403 before reading the status of a date outside the caller's grant (#677)", async () => {
      // The grant-filtered read finds nothing; the unfiltered one finds a
      // Confirmed date, whose status the caller must not learn.
      readsOfDate(null, { id: 'occ-1', status: OccurrenceStatus.Confirmed });

      const rejection = await service.removeOccurrence('event-1', 'occ-1').catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.remove'));
      expect(db.eventOccurrence.delete).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The delete repeats the delete conditions, so one that finds no row was
    // refused by them alone: 403, logged at debug (#238).
    it('answers 403 when the delete conditions refuse the delete, logged at debug (#238)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      db.eventOccurrence.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for a delete.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.removeOccurrence('event-1', 'occ-1')).rejects.toThrow(
        new ForbiddenException(t('common.forbidden.remove')),
      );
      expect(debugLog).toHaveBeenCalledWith(
        'Removing occurrence occ-1 from event event-1: the scoped write matched no row',
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
      const failure = new Error('db down');
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);
      db.eventOccurrence.delete.mockRejectedValue(failure);

      await expect(service.removeOccurrence('event-1', 'occ-1')).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        'Error removing occurrence occ-1 from event event-1: db down',
        failure.stack,
      );
    });
  });

  /**
   * Deleting a date deletes its lineup games with it, in the database, so the
   * removal reads them first and reports each one (#1310).
   */
  describe('the lineup games that go with a removed date (#1310)', () => {
    const wentWithDate = (id: string) => ({
      id,
      eventId: null,
      occurrenceId: 'occ-1',
      platformGameId: `pg-${id}`,
      suppliedById: `gl-${id}`,
      nominationId: null,
      addedById: null,
      role: ScheduledGameRole.Primary,
    });

    /** The read of the date's own games under the lock, told apart from the read for the answer by its one date. */
    const isDateRead = ({ where }: { where: object }) => 'occurrenceId' in where && where.occurrenceId === 'occ-1';

    const gameEvents = () =>
      emitter.emit.mock.calls
        .filter(([name]) => name === GameRemovedFromEventEvent.eventName)
        .map(([, event]) => event);

    beforeEach(() => {
      const row = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Proposed });
      db.eventOccurrence.findUnique.mockResolvedValue(row);
      db.eventOccurrence.delete.mockResolvedValue(row);
      db.eventGame.findMany.mockImplementation(((args: { where: object }) =>
        Promise.resolve(isDateRead(args) ? [wentWithDate('eg-1'), wentWithDate('eg-2')] : [])) as never);
      db.eventGame.count.mockResolvedValue(2);
    });

    it('emits each lineup game that went with the date, after the date (#1310)', async () => {
      await service.removeOccurrence('event-1', 'occ-1');

      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([
        OccurrenceEvents.OccurrenceRemoved,
        GameRemovedFromEventEvent.eventName,
        GameRemovedFromEventEvent.eventName,
      ]);
      expect(gameEvents()).toEqual([
        expect.objectContaining({
          actingUserId: MOCK_ACTING_USER_ID,
          before: wentWithDate('eg-1'),
          eventId: 'event-1',
          reason: LineupRemovalReason.DateRemoved,
          wasAhead: true,
        }),
        expect.objectContaining({
          before: wentWithDate('eg-2'),
          reason: LineupRemovalReason.DateRemoved,
          wasAhead: true,
        }),
      ]);
    });

    // A cancelled, declined or started date's games are deleted all the same,
    // so each is still audited; `wasAhead` is what keeps the attendees from
    // being told.
    it('emits the games of a date no longer ahead, marked as not ahead (#1310)', async () => {
      db.eventGame.count.mockResolvedValue(0);

      await service.removeOccurrence('event-1', 'occ-1');

      expect(gameEvents().map(({ subjectId, wasAhead }) => [subjectId, wasAhead])).toEqual([
        ['eg-1', false],
        ['eg-2', false],
      ]);
    });

    // Removing the last date can put the event's own lineup ahead again, whose
    // games nobody is bringing leave for a reason of their own.
    it("keeps the reason of a game the removal takes off the event's own lineup (#1310)", async () => {
      const ownGame = { ...wentWithDate('eg-own'), eventId: 'event-1', occurrenceId: null };
      db.eventGame.findMany.mockImplementation(((args: { where: object }) => {
        if (isDateRead(args)) {
          return Promise.resolve([wentWithDate('eg-1')]);
        }

        return Promise.resolve('suppliedBy' in args.where ? [ownGame] : []);
      }) as never);

      await service.removeOccurrence('event-1', 'occ-1');

      expect(gameEvents().map(({ reason, subjectId }) => [subjectId, reason])).toEqual([
        ['eg-1', LineupRemovalReason.DateRemoved],
        ['eg-own', LineupRemovalReason.NobodyBringing],
      ]);
    });

    it('reads the games under the lock, before the delete (#1310)', async () => {
      await service.removeOccurrence('event-1', 'occ-1');

      const read = db.eventGame.findMany.mock.calls.findIndex(([args]) => isDateRead(args as { where: object }));
      expect(db.eventGame.findMany.mock.calls[read]).toEqual([
        {
          where: { occurrenceId: 'occ-1' },
          select: LINEUP_GAME_SNAPSHOT_SELECT,
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
      ]);
      expect(db.eventGame.count.mock.calls).toEqual([
        [{ where: { occurrenceId: 'occ-1', ...lineupStillAhead(expect.any(Date)) } }],
      ]);

      for (const readAt of [
        db.eventGame.findMany.mock.invocationCallOrder[read],
        db.eventGame.count.mock.invocationCallOrder[0],
      ]) {
        expect(readAt).toBeGreaterThan(db.$queryRaw.mock.invocationCallOrder[0]);
        expect(readAt).toBeLessThan(db.eventOccurrence.delete.mock.invocationCallOrder[0]);
      }
    });

    // A date can start while the removal waits on the event's lock. Its games
    // are then no longer ahead, and nobody is told of them.
    it('judges whether the games were still ahead at the time it took the lock (#1310)', async () => {
      const requested = new Date('2026-11-20T17:59:59Z');
      const locked = new Date('2026-11-20T18:00:01Z');
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(requested);

      try {
        db.$queryRaw.mockImplementation((() => {
          jest.setSystemTime(locked);

          return Promise.resolve([]);
        }) as never);

        await service.removeOccurrence('event-1', 'occ-1');

        expect(db.eventGame.count.mock.calls).toEqual([
          [{ where: { occurrenceId: 'occ-1', ...lineupStillAhead(locked) } }],
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('emits none for a refused removal (#1310)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Confirmed }),
      );

      await expect(service.removeOccurrence('event-1', 'occ-1')).rejects.toThrow(BadRequestException);

      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  /**
   * A game stays on a date that has started when its supplier leaves, or when
   * its entry comes off their offered games (#551), and the removal route
   * refuses a lineup that has started (#769). Moving that date's start to one
   * still to come, adding a date, or removing the last one puts the lineup
   * ahead again, holding a game nobody is bringing. Each of those writes takes
   * such games off in its own transaction.
   */
  describe('a lineup a date write puts ahead again', () => {
    const NEXT_WEEK = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const dateWrites = [
      { name: 'addOccurrence', op: 'create' },
      { name: 'updateOccurrence', op: 'update' },
      { name: 'removeOccurrence', op: 'delete' },
    ] as const;

    const run = (name: (typeof dateWrites)[number]['name']) => {
      switch (name) {
        case 'addOccurrence':
          return service.addOccurrence('event-1', { startDate: NEXT_WEEK });
        case 'updateOccurrence':
          return service.updateOccurrence('event-1', 'occ-1', { startDate: NEXT_WEEK });
        case 'removeOccurrence':
          return service.removeOccurrence('event-1', 'occ-1');
      }
    };

    /** The lineup game the write takes off, as its domain event reports it. */
    const takenOff = {
      id: 'eg-off',
      eventId: null,
      occurrenceId: 'occ-2',
      platformGameId: 'pg-off',
      suppliedById: 'gl-not-attending',
      nominationId: null,
      addedById: null,
      role: ScheduledGameRole.Primary,
    };

    /**
     * The read for games nobody is bringing finds the one game. The date's own
     * games, read for the answer, are none: they name a supplier the row above
     * doesn't carry.
     */
    const gamesTakenOff = () =>
      db.eventGame.findMany.mockImplementation(((args: { where: object }) =>
        Promise.resolve('suppliedBy' in args.where ? [takenOff] : [])) as never);

    beforeEach(() => {
      // Undated, so a confirm isn't refused as a passed date (#1005).
      const row = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', startDate: null, endDate: null });
      db.event.findUnique.mockResolvedValue(eventRow());
      // A removal's status read, within its ceiling, finds the date Proposed,
      // which a removal takes.
      db.eventOccurrence.findUnique.mockImplementation((async ({ where }: { where: object }) =>
        'AND' in where ? { ...row, status: OccurrenceStatus.Proposed } : row) as never);
      db.eventOccurrence.create.mockResolvedValue(row);
      db.eventOccurrence.update.mockResolvedValue(row);
      db.eventOccurrence.delete.mockResolvedValue(row);
    });

    // FOR NO KEY UPDATE conflicts with the FOR SHARE a supplier leaving, or
    // an entry coming off, takes on the same row, and not with the FOR KEY
    // SHARE a game added to the lineup takes through its key.
    it.each(dateWrites)("$name locks the event's row before it writes", async ({ name, op }) => {
      await run(name);

      const [[lock]] = db.$queryRaw.mock.calls;
      expect(rawQueryText(lock)).toMatch(/^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/);
      expect((lock as unknown as Prisma.Sql).values).toEqual(['event-1']);
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.eventOccurrence[op].mock.invocationCallOrder[0]);
      expect(db.$transaction).toHaveBeenCalledTimes(1);
    });

    // The event can be deleted, or its household, between the read before
    // the lock and the write; the check under the lock is the one that holds
    // (#1065).
    it.each(dateWrites)(
      '$name refuses a deleted event under its lock, and writes nothing (#1065)',
      async ({ name, op }) => {
        db.event.count.mockResolvedValue(0);

        await expect(run(name)).rejects.toBeInstanceOf(NotFoundException);

        expect(db.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', ...liveEventWhere() } });
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.event.count.mock.invocationCallOrder[0]);
        expect(db.eventOccurrence[op]).not.toHaveBeenCalled();
        expect(db.eventGame.deleteMany).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      },
    );

    it.each(dateWrites)(
      '$name takes off each game still ahead whose supplier is out of the event, or whose entry came off their offered games',
      async ({ name, op }) => {
        gamesTakenOff();

        await run(name);

        expect(db.eventGame.findMany).toHaveBeenLastCalledWith({
          where: {
            suppliedBy: {
              is: {
                attendee: { is: { eventId: 'event-1' } },
                OR: [
                  { removedAt: { not: null } },
                  {
                    attendee: {
                      is: {
                        OR: [{ removedAt: { not: null } }, { status: EventParticipationStatus.NotAttending }],
                      },
                    },
                  },
                  { collection: { is: { deletedAt: { not: null } } } },
                ],
              },
            },
            ...lineupStillAhead(expect.any(Date)),
          },
          select: expect.any(Object),
        });
        expect(db.eventGame.findMany.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
          db.eventOccurrence[op].mock.invocationCallOrder[0],
        );
        expect(db.eventGame.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['eg-off'] } } });
        expect(db.eventGame.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(
          db.eventOccurrence[op].mock.invocationCallOrder[0],
        );
      },
    );

    // A date can start while the write waits on the event's lock, and a date
    // that has started keeps its lineup.
    it.each(dateWrites)(
      '$name judges which games are still ahead at the time it took the lock (#1310)',
      async ({ name }) => {
        const requested = new Date('2026-11-20T17:59:59Z');
        const locked = new Date('2026-11-20T18:00:01Z');
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(requested);

        try {
          db.$queryRaw.mockImplementation((() => {
            jest.setSystemTime(locked);

            return Promise.resolve([]);
          }) as never);

          await run(name);

          expect(db.eventGame.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: expect.objectContaining(lineupStillAhead(locked)) }),
          );
        } finally {
          jest.useRealTimers();
        }
      },
    );

    // A game removed from its owner's collection is supplied by nobody, though
    // its offer stays in place, so a date write takes it off a lineup it puts
    // ahead again, as it does a game whose offer was taken back (#1221).
    // This pins the read's filter only; the mock finds the game whatever the
    // filter says.
    it.each(dateWrites)(
      'writeEventDates counts a game whose collection entry was removed as nobody bringing it, on $name (#1221)',
      async ({ name }) => {
        gamesTakenOff();

        await run(name);

        expect(db.eventGame.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              suppliedBy: {
                is: expect.objectContaining({
                  OR: expect.arrayContaining([{ collection: { is: { deletedAt: { not: null } } } }]),
                }),
              },
            }),
          }),
        );
      },
    );

    it.each(dateWrites)('$name reports each game it took off, after the date itself', async ({ name }) => {
      gamesTakenOff();

      await run(name);

      const [eventName, removed] = emitter.emit.mock.calls.at(-1) ?? [];
      expect(eventName).toBe(GameRemovedFromEventEvent.eventName);
      expect(removed).toBeInstanceOf(GameRemovedFromEventEvent);
      expect(removed.subjectId).toBe('eg-off');
      expect(removed.eventId).toBe('event-1');
    });

    // The notification tells the table nobody was bringing the game and
    // spares whoever wrote the date (#769).
    it.each(dateWrites)(
      '$name reports each game as one nobody is bringing, by the user who wrote it',
      async ({ name }) => {
        gamesTakenOff();

        await run(name);

        const removed = emitter.emit.mock.calls.at(-1)?.[1];
        expect(removed.reason).toBe(LineupRemovalReason.NobodyBringing);
        expect(removed.actingUserId).toBe(MOCK_ACTING_USER_ID);
      },
    );

    it.each(dateWrites)('$name takes nothing off when every game ahead has someone bringing it', async ({ name }) => {
      await run(name);

      expect(db.eventGame.deleteMany).not.toHaveBeenCalled();
      expect(emitter.emit.mock.calls.map(([eventName]) => eventName)).not.toContain(
        GameRemovedFromEventEvent.eventName,
      );
    });

    it.each(dateWrites)('$name reports nothing when its transaction fails', async ({ name }) => {
      gamesTakenOff();
      db.eventGame.deleteMany.mockRejectedValue(new Error('deadlock detected'));

      await expect(run(name)).rejects.toThrow('deadlock detected');

      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('updateOccurrence answers without the games it took off', async () => {
      db.eventGame.findMany
        .mockResolvedValueOnce([game('eg-off', 'occ-1'), game('eg-kept', 'occ-1')] as never)
        .mockResolvedValueOnce([{ ...takenOff, occurrenceId: 'occ-1' }] as never);

      const answer = await service.updateOccurrence('event-1', 'occ-1', { startDate: NEXT_WEEK });

      expect(answer.games.map(({ id }) => id)).toEqual(['eg-kept']);
    });
  });

  describe('status transitions', () => {
    it('confirmOccurrence filters by UPDATE conditions on confirmedAt (#979)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.confirmOccurrence('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'confirmedAt',
      );
    });

    it('declineOccurrence filters by UPDATE conditions on declinedAt (#979)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.declineOccurrence('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'declinedAt',
      );
    });

    it('cancelOccurrence filters by UPDATE conditions on cancelledAt (#979)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Confirmed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue({ id: 'occ-1' } as EventOccurrence);

      await service.cancelOccurrence('event-1', 'occ-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'cancelledAt',
      );
    });

    it('confirmOccurrence emits an OccurrenceStatusChangedEvent under the Confirmed name', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Confirmed }),
      );

      await service.confirmOccurrence('event-1', 'occ-1');

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(OccurrenceEvents.OccurrenceConfirmed);
      expect(emitted).toBeInstanceOf(OccurrenceStatusChangedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.subjectId).toBe('occ-1');
      expect(emitted.before).toEqual({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Proposed });
      expect(emitted.after).toEqual({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Confirmed });
    });

    it("carries the date's label and who acted on a status change (#802)", async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({
          id: 'occ-1',
          eventId: 'event-1',
          status: OccurrenceStatus.Confirmed,
          label: 'Saturday evening',
        }),
      );

      await service.confirmOccurrence('event-1', 'occ-1');

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.occurrenceLabel).toBe('Saturday evening');
      expect(emitted.actingUserId).toBe(MOCK_ACTING_USER_ID);
    });

    // getActingUserId answers 403 for an actor with no user behind it.
    it('carries a null actor when the actor is not a user (#802)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException();
      });
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Confirmed }),
      );

      await service.confirmOccurrence('event-1', 'occ-1');

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.actingUserId).toBeNull();
    });

    describe('a passed Proposed date (#1005)', () => {
      const HOUR = 60 * 60 * 1000;
      const passed = () => ({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: new Date(Date.now() - HOUR),
        endDate: null,
      });
      const upcoming = () => ({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: new Date(Date.now() + HOUR),
        endDate: null,
      });

      it('refuses to confirm a Proposed date that has passed (#1005)', async () => {
        db.eventOccurrence.findUnique.mockResolvedValue(passed() as never);

        const rejection: unknown = await service.confirmOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({
          code: 'OCCURRENCE_DATE_PASSED',
          message: t('errors.occurrence.confirm_date_passed'),
        });
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      });

      it('reads whether the date has passed again under the event lock (#1005)', async () => {
        db.eventOccurrence.findUnique
          .mockResolvedValueOnce(upcoming() as never)
          .mockResolvedValueOnce(passed() as never);

        const rejection: unknown = await service.confirmOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({ code: 'OCCURRENCE_DATE_PASSED' });
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      });

      it('still declines a Proposed date that has passed (#1005)', async () => {
        db.eventOccurrence.findUnique.mockResolvedValue(passed() as never);
        db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

        await service.declineOccurrence('event-1', 'occ-1');

        expect(db.eventOccurrence.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: OccurrenceStatus.Declined }) }),
        );
      });
    });

    it('rejects an illegal source status', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Confirmed,
      } as EventOccurrence);
      const rejection: unknown = await service.confirmOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect((rejection as CodedHttpException).getResponse()).toMatchObject({
        code: 'OCCURRENCE_TRANSITION_NOT_ALLOWED',
        state: OccurrenceStatus.Confirmed,
      });
    });

    // The message names where the date is in a whole sentence, never the enum's
    // name, and the status and target travel as fields (#1114).
    it('refuses to cancel a Proposed date with OCCURRENCE_TRANSITION_NOT_ALLOWED (#1114)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as never);

      const rejection: unknown = await service.cancelOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect((rejection as CodedHttpException).getStatus()).toBe(400);
      expect((rejection as CodedHttpException).getResponse()).toMatchObject({
        code: 'OCCURRENCE_TRANSITION_NOT_ALLOWED',
        state: OccurrenceStatus.Proposed,
        to: OccurrenceStatus.Cancelled,
        message: t('errors.occurrence.state.proposed'),
      });
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
    });

    // A cancel holds the event's row and turns its Confirmed dates Cancelled
    // and its Proposed ones Declined. A status change that comes second sees
    // the cancel; one that comes first is caught by the cancel's updates. So
    // no date stays Confirmed, and one the cascade already moved isn't written
    // and announced a second time (#795). The read before the lock answers for
    // the event before the date; the one under it holds against the race
    // (#956).
    it.each([
      ['confirmOccurrence', OccurrenceStatus.Proposed, () => service.confirmOccurrence('event-1', 'occ-1')],
      ['declineOccurrence', OccurrenceStatus.Proposed, () => service.declineOccurrence('event-1', 'occ-1')],
      ['cancelOccurrence', OccurrenceStatus.Confirmed, () => service.cancelOccurrence('event-1', 'occ-1')],
    ])(
      "%s reads the event's state before its lock, and again under it before the write (#795, #956)",
      async (_, from, run) => {
        db.eventOccurrence.findUnique.mockResolvedValue({
          id: 'occ-1',
          status: from,
          startDate: null,
          endDate: null,
        } as never);
        db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

        await run();

        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.$queryRaw).toHaveBeenCalledTimes(1);
        expect(rawQueryText(db.$queryRaw.mock.calls[0][0])).toMatch(
          /^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/,
        );
        const [lock] = db.$queryRaw.mock.invocationCallOrder;
        const [early, locked, ...rest] = stateReads();
        expect(rest).toEqual([]);
        expect(early).toBeLessThan(lock);
        expect(lock).toBeLessThan(locked);
        expect(locked).toBeLessThan(db.eventOccurrence.update.mock.invocationCallOrder[0]);
      },
    );

    it('refuses to confirm a date of a cancelled event with 400 (#795)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as never);
      eventIsCancelled();

      const rejection: unknown = await service.confirmOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect(rejection).toMatchObject({ status: Http.BadRequest, code: 'EVENT_CANCELLED' });
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // A status change stamps the date at the time it took the event's lock,
    // as a host's open does, and its domain event, and so the audit entry,
    // carries that time. A cancel that waited on the lock while a host opened
    // the date is stamped after that open, so the date never reads as ending
    // before it went live (#1747).
    it.each([
      {
        name: 'confirmOccurrence',
        from: OccurrenceStatus.Proposed,
        column: 'confirmedAt',
        run: () => service.confirmOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'declineOccurrence',
        from: OccurrenceStatus.Proposed,
        column: 'declinedAt',
        run: () => service.declineOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'cancelOccurrence',
        from: OccurrenceStatus.Confirmed,
        column: 'cancelledAt',
        run: () => service.cancelOccurrence('event-1', 'occ-1'),
      },
    ])(
      '$name stamps the date at the time it took the event’s lock, after the lock waited (#1747)',
      async ({ from, column, run }) => {
        const requested = new Date('2026-11-15T12:00:00Z');
        const locked = new Date(requested.getTime() + 30 * 60_000);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(requested);

        try {
          db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: from, startDate: null } as never);
          db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));
          db.$queryRaw.mockImplementation(((query: unknown) => {
            if (/FOR NO KEY UPDATE$/.test(rawQueryText(query))) {
              jest.setSystemTime(locked);
            }

            return Promise.resolve([]);
          }) as never);

          await run();

          const [[{ data }]] = db.eventOccurrence.update.mock.calls as unknown as [[{ data: Record<string, unknown> }]];
          expect(data[column]).toEqual(locked);
          expect(emitter.emit.mock.calls[0][1].initiatedAt).toEqual(locked);
        } finally {
          jest.useRealTimers();
        }
      },
    );

    // The race the rule closes: a cancel that waited on the lock while a host
    // opened the date reads as ending at its cancel, after the open (#1747).
    it('answers a cancel that waited on a host’s open as ended no earlier than the open (#1747)', async () => {
      const requested = new Date('2026-11-15T12:00:00Z');
      const openedAt = new Date(requested.getTime() + 10 * 60_000);
      const locked = new Date(requested.getTime() + 11 * 60_000);
      const hour = 60 * 60 * 1000;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(requested);

      try {
        const confirmed = makeEventOccurrence({
          id: 'occ-1',
          eventId: 'event-1',
          status: OccurrenceStatus.Confirmed,
          startDate: openedAt,
          endDate: new Date(openedAt.getTime() + 2 * hour),
        });
        db.eventOccurrence.findUnique
          .mockResolvedValueOnce(confirmed)
          .mockResolvedValueOnce({ ...confirmed, openedAt } as never);
        db.eventOccurrence.update.mockImplementation(((args: { data: Partial<EventOccurrence> }) =>
          Promise.resolve({ ...confirmed, openedAt, ...args.data, policy: null })) as never);
        db.$queryRaw.mockImplementation(((query: unknown) => {
          if (/FOR NO KEY UPDATE$/.test(rawQueryText(query))) {
            jest.setSystemTime(locked);
          }

          return Promise.resolve([]);
        }) as never);

        const cancelled = await service.cancelOccurrence('event-1', 'occ-1');

        expect(cancelled).toEqual(expect.objectContaining({ liveState: 'Ended', endsAt: locked }));
        expect(cancelled.endsAt?.getTime()).toBeGreaterThan(openedAt.getTime());
      } finally {
        jest.useRealTimers();
      }
    });

    // Read first as Proposed; under the lock it is Declined, as the event's
    // cancel left it, though the event has been reopened since. Confirming it
    // would revive a date the cancel declined.
    it.each([
      ['confirmOccurrence', OccurrenceStatus.Proposed, () => service.confirmOccurrence('event-1', 'occ-1')],
      ['declineOccurrence', OccurrenceStatus.Proposed, () => service.declineOccurrence('event-1', 'occ-1')],
      ['cancelOccurrence', OccurrenceStatus.Confirmed, () => service.cancelOccurrence('event-1', 'occ-1')],
    ])(
      '%s answers 400 when the date has moved on by the time it holds the lock, writing nothing (#795)',
      async (_, from, run) => {
        const moved = from === OccurrenceStatus.Proposed ? OccurrenceStatus.Declined : OccurrenceStatus.Cancelled;
        db.eventOccurrence.findUnique
          .mockResolvedValueOnce({ id: 'occ-1', status: from, startDate: null, endDate: null } as never)
          .mockResolvedValueOnce({ id: 'occ-1', status: moved, startDate: null, endDate: null } as never);

        const rejection: unknown = await run().catch((e: unknown) => e);

        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getStatus()).toBe(400);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({
          code: 'OCCURRENCE_TRANSITION_NOT_ALLOWED',
          state: moved,
        });
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.eventOccurrence.findUnique.mock.invocationCallOrder[1],
        );
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        // The 400 it raised under the lock is the route's answer (#238).
        expect(errorLog).not.toHaveBeenCalled();
      },
    );

    // The write repeats the update conditions on the status column, so one
    // that finds no row was refused by them alone: 403, logged at debug (#238).
    it('answers 403 when the update conditions refuse the transition, logged at debug (#238)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: OccurrenceStatus.Proposed } as never);
      db.eventOccurrence.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.declineOccurrence('event-1', 'occ-1')).rejects.toThrow(
        new ForbiddenException(t('common.forbidden.update')),
      );
      expect(debugLog).toHaveBeenCalledWith(
        `Transitioning occurrence occ-1 to ${OccurrenceStatus.Declined}: the scoped write matched no row`,
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The route's check is by type alone, so a grant on another event passes
    // it: a host of event B confirming a date of event A. Whatever the date's
    // status, that caller is told only 403, never the 400 that would say
    // where the date is (#1747).
    it.each([
      ['confirmOccurrence', OccurrenceStatus.Confirmed, () => service.confirmOccurrence('event-1', 'occ-1')],
      ['declineOccurrence', OccurrenceStatus.Confirmed, () => service.declineOccurrence('event-1', 'occ-1')],
      ['cancelOccurrence', OccurrenceStatus.Proposed, () => service.cancelOccurrence('event-1', 'occ-1')],
    ])(
      '%s answers 403, not 400, for a date in the wrong status outside the caller’s ceiling (#1747)',
      async (_, wrongStatus, run) => {
        // A read within the ceiling finds nothing; one without it finds the
        // date in a status the transition can't start from.
        const date = { id: 'occ-1', status: wrongStatus, startDate: null, endDate: null };
        db.eventOccurrence.findUnique.mockImplementation((({ where }: { where: object }) =>
          Promise.resolve('AND' in where ? null : date)) as never);

        const rejection: unknown = await run().catch((e: unknown) => e);

        expect(rejection).toBeInstanceOf(ForbiddenException);
        expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.update'));
        expect(db.eventOccurrence.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      },
    );

    // A grant lost between the read before the lock and the one under it
    // answers 403 too, before the event's cancel is read (#1747).
    it("answers 403 before telling an unauthorized caller the event's cancel, under the lock (#1747)", async () => {
      db.eventOccurrence.findUnique
        .mockResolvedValueOnce({
          id: 'occ-1',
          status: OccurrenceStatus.Proposed,
          startDate: null,
          endDate: null,
        } as never)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'occ-1' } as never);
      // Cancelled only from the lock on, or the check before it answers first.
      eventChangesAtLock({ cancelledAt: new Date() });

      const rejection: unknown = await service.confirmOccurrence('event-1', 'occ-1').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(stateReads()).toHaveLength(1);
    });

    it('answers 404 for a date not in the event, within the ceiling or not (#1747)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue(null);

      await expect(service.confirmOccurrence('event-1', 'occ-1')).rejects.toThrow(NotFoundException);
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
    });

    it('reads the date within the ceiling on the column the change writes (#1747)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as never);
      db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.declineOccurrence('event-1', 'occ-1');

      // Before the lock and again under it.
      const ceiled = db.eventOccurrence.findUnique.mock.calls.filter(
        ([args]) => (args as { where: { AND?: unknown } }).where.AND !== undefined,
      );
      expect(ceiled).toHaveLength(2);

      for (const [args] of ceiled) {
        expect(args).toEqual(expect.objectContaining({ where: { id: 'occ-1', eventId: 'event-1', AND: [COND] } }));
      }

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventOccurrence,
        Action.update,
        'declinedAt',
      );
    });

    it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
      const failure = new Error('db down');
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: OccurrenceStatus.Proposed } as never);
      db.eventOccurrence.update.mockRejectedValue(failure);

      await expect(service.declineOccurrence('event-1', 'occ-1')).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(
        `Error transitioning occurrence occ-1 to ${OccurrenceStatus.Declined}: db down`,
        failure.stack,
      );
    });

    it('writes only from the status it read under the lock, and reports that status as before (#795)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as never);
      db.eventOccurrence.update.mockResolvedValue(
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Declined }),
      );

      await service.declineOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'occ-1', status: OccurrenceStatus.Proposed, AND: [COND] },
        }),
      );
      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted.before).toEqual({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Proposed });
    });

    it('cancelOccurrence writes the reason given, with who cancelled and when (#795)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: OccurrenceStatus.Confirmed } as never);
      db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.cancelOccurrence('event-1', 'occ-1', 'rain');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            status: OccurrenceStatus.Cancelled,
            cancelledAt: expect.any(Date),
            cancelledById: MOCK_ACTING_USER_ID,
            cancelReason: 'rain',
          },
        }),
      );
    });

    it('cancelOccurrence writes no reason when none is given (#795)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({ id: 'occ-1', status: OccurrenceStatus.Confirmed } as never);
      db.eventOccurrence.update.mockResolvedValue(makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }));

      await service.cancelOccurrence('event-1', 'occ-1');

      expect(db.eventOccurrence.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ cancelReason: null }) }),
      );
    });
  });

  describe('submitAvailability', () => {
    /** The date's row as the share-locked read inside the vote's transaction finds it (#1005). */
    const dateUnderLock = (row: Pick<EventOccurrence, 'status' | 'startDate' | 'endDate'> | null) =>
      db.$queryRaw.mockImplementation(((query: unknown) =>
        Promise.resolve(
          /FROM event_occurrences .* FOR SHARE$/.test(rawQueryText(query)) && row !== null ? [row] : [],
        )) as never);

    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1' } as never);
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      dateUnderLock({ status: OccurrenceStatus.Proposed, startDate: null, endDate: null });
      db.eventAvailabilityVote.upsert.mockResolvedValue({
        id: 'vote-1',
        occurrenceId: 'occ-1',
        attendeeId: 'att-1',
        response: AvailabilityResponse.Available,
      } as EventAvailabilityVote);
    });

    it('emits a create-shaped AvailabilityVoteSubmittedEvent on the first vote', async () => {
      db.eventAvailabilityVote.findUnique.mockResolvedValue(null);

      await service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available });

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(AvailabilityVoteSubmittedEvent.eventName);
      expect(emitted).toBeInstanceOf(AvailabilityVoteSubmittedEvent);
      expect(emitted.action).toBe('create');
      expect(emitted.subjectId).toBe('vote-1');
      expect(emitted.before).toBeNull();
      expect(emitted.after).toEqual({
        id: 'vote-1',
        occurrenceId: 'occ-1',
        attendeeId: 'att-1',
        response: AvailabilityResponse.Available,
      });
    });

    it('emits an update-shaped AvailabilityVoteSubmittedEvent on a re-vote', async () => {
      db.eventAvailabilityVote.findUnique.mockResolvedValue({
        id: 'vote-1',
        response: AvailabilityResponse.Maybe,
      } as EventAvailabilityVote);

      await service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available });

      const [, emitted] = emitter.emit.mock.calls[0];
      expect(emitted).toBeInstanceOf(AvailabilityVoteSubmittedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.before).toEqual({ id: 'vote-1', response: AvailabilityResponse.Maybe });
      expect(emitted.after).toEqual({ id: 'vote-1', response: AvailabilityResponse.Available });
    });

    // The route's policy check judges the vote by type alone, and an event
    // role is rendered once per attendance, so the vote grant from one event
    // passed a vote in any other the actor attends. The service checks the
    // vote against the attendee casting it, in this event.
    it('checks the vote against the attendee casting it, in the event in the path', async () => {
      db.eventAvailabilityVote.findUnique.mockResolvedValue(null);

      await service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
        Action.create,
        ResourceType.EventAvailabilityVote,
        { occurrenceId: 'occ-1', attendeeId: 'att-1', attendee: { userId: 'user-1', eventId: 'event-1' } },
      );
    });

    it('refuses availability on a Confirmed date with OCCURRENCE_NOT_PROPOSED (#1114)', async () => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        status: OccurrenceStatus.Confirmed,
        startDate: null,
        endDate: null,
      } as never);

      const rejection: unknown = await service
        .submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available })
        .catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CodedHttpException);
      expect((rejection as CodedHttpException).getStatus()).toBe(400);
      expect((rejection as CodedHttpException).getResponse()).toMatchObject({
        code: 'OCCURRENCE_NOT_PROPOSED',
        state: OccurrenceStatus.Confirmed,
        message: t('errors.occurrence.state.confirmed'),
      });
      expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
    });

    describe('a passed Proposed date (#1005)', () => {
      const HOUR = 60 * 60 * 1000;

      it('refuses a vote on a Proposed date that has passed, with OCCURRENCE_DATE_PASSED (#1005)', async () => {
        db.eventOccurrence.findUnique.mockResolvedValue({
          id: 'occ-1',
          status: OccurrenceStatus.Proposed,
          startDate: new Date(Date.now() - HOUR),
          endDate: null,
        } as never);

        const rejection: unknown = await service
          .submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available })
          .catch((e: unknown) => e);

        expect(db.eventOccurrence.findUnique).toHaveBeenCalledWith({
          where: { id: 'occ-1', eventId: 'event-1' },
          select: { id: true, status: true, startDate: true, endDate: true },
        });
        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({
          code: 'OCCURRENCE_DATE_PASSED',
          message: t('errors.occurrence.vote_date_passed'),
        });
        expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      });

      it('refuses a vote on a Proposed date that ends exactly now (#1005)', async () => {
        const now = new Date('2026-11-15T12:00:00Z');
        jest.useFakeTimers().setSystemTime(now);

        try {
          db.eventOccurrence.findUnique.mockResolvedValue({
            id: 'occ-1',
            status: OccurrenceStatus.Proposed,
            startDate: new Date(now.getTime() - HOUR),
            endDate: now,
          } as never);

          const rejection: unknown = await service
            .submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available })
            .catch((e: unknown) => e);

          expect(rejection).toBeInstanceOf(CodedHttpException);
          expect((rejection as CodedHttpException).getResponse()).toMatchObject({ code: 'OCCURRENCE_DATE_PASSED' });
          expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      // The early read can be overtaken by an edit moving the date into the
      // past, or by a confirm. The vote reads the date again under a share
      // lock those writes conflict with, and judges it as they left it.
      it('reads the date again under a share lock and refuses one that has passed meanwhile (#1005)', async () => {
        dateUnderLock({ status: OccurrenceStatus.Proposed, startDate: new Date(Date.now() - HOUR), endDate: null });

        const rejection: unknown = await service
          .submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available })
          .catch((e: unknown) => e);

        // After the event's share lock, which comes first (#1065).
        expect(rawQueryText(db.$queryRaw.mock.calls[1][0])).toMatch(/FROM event_occurrences WHERE id = \? FOR SHARE$/);
        expect(rejection).toBeInstanceOf(CodedHttpException);
        expect((rejection as CodedHttpException).getResponse()).toMatchObject({ code: 'OCCURRENCE_DATE_PASSED' });
        expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      });

      it('refuses a vote on a date confirmed meanwhile, read under the share lock', async () => {
        dateUnderLock({ status: OccurrenceStatus.Confirmed, startDate: null, endDate: null });

        await expect(
          service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available }),
        ).rejects.toThrow(CodedHttpException);
        expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      });

      it('answers 404 for a date removed meanwhile, read under the share lock', async () => {
        dateUnderLock(null);

        await expect(
          service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available }),
        ).rejects.toThrow(NotFoundException);
        expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      });

      it('writes the vote inside the transaction that holds the share lock', async () => {
        db.eventAvailabilityVote.findUnique.mockResolvedValue(null);

        await service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available });

        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.eventAvailabilityVote.upsert.mock.invocationCallOrder[0],
        );
      });

      it('takes a vote on a Proposed date with no start (#1005)', async () => {
        db.eventOccurrence.findUnique.mockResolvedValue({
          id: 'occ-1',
          status: OccurrenceStatus.Proposed,
          startDate: null,
          endDate: null,
        } as never);
        db.eventAvailabilityVote.findUnique.mockResolvedValue(null);

        await service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available });

        expect(db.eventAvailabilityVote.upsert).toHaveBeenCalled();
      });
    });

    it('refuses before writing when the instance check denies', async () => {
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(
        service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available }),
      ).rejects.toThrow(ForbiddenException);
      expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
    });
  });

  /**
   * #512. The summary counts three collections, and each composes its own
   * scope. The route's guard is type-level, `can(read, EventAvailabilityVote)`,
   * which every event role passes for ANY event, so the query is the only
   * place the path's event is bound to the caller's own.
   */
  describe('getAvailabilitySummary', () => {
    beforeEach(() => {
      db.event.count.mockResolvedValue(1);
      db.eventAttendee.findMany.mockResolvedValue([]);
      db.eventOccurrence.findMany.mockResolvedValue([]);
      db.eventAvailabilityVote.findMany.mockResolvedValue([]);
    });

    it('composes the occurrence half, declaring the path event as its scope', async () => {
      await service.getAvailabilitySummary('event-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: 'event-1' });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: 'event-1', AND: [COND] } }),
      );
    });

    // Before #512 this half filtered on `eventId` and ANDed no ceiling at all,
    // so an attendee of one event could read another event's attendance counts
    // (`total`, `registered`, `guests`, `byStatus`, `eligibleVoters`). With the
    // ceiling in, an event the caller holds no attendee rule for counts zero.
    it('composes the attendee half too, so its counts are clipped by the caller’s attendee ceiling', async () => {
      await service.getAvailabilitySummary('event-1');

      // Without the attendees a host removed: they count toward nothing.
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        eventId: 'event-1',
        removedAt: null,
      });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read);
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: 'event-1', removedAt: null, AND: [COND] } }),
      );
    });

    // The votes are the route's own type and the third collection counted
    // here. They are a read of their own, with the ceiling in its top-level
    // `where`: nested in the occurrence read as an `include` filter, a
    // deny-all ceiling is dropped by Prisma rather than turned into no rows.
    it('composes the votes as a read of their own, declaring the path event as its scope', async () => {
      await service.getAvailabilitySummary('event-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAvailabilityVote, Action.read, {
        occurrence: { is: { eventId: 'event-1' } },
      });
      expect(db.eventAvailabilityVote.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { occurrence: { is: { eventId: 'event-1' } }, AND: [COND] } }),
      );
    });

    // Unmatched, a vote from an attendee the caller may not read counted in
    // `totalVotes` and `voters` but not in `eligibleVoters`: an API key that
    // may read one attendee read `eligibleVoters: 1` beside every vote cast,
    // and a `participationRate` above 1.
    it('counts only the votes of the attendees it counts, on the occurrences it returns', async () => {
      db.eventAttendee.findMany.mockResolvedValue([
        withVoteGrant(
          makeEventAttendee({
            id: 'att-1',
            eventId: 'event-1',
            userId: 'user-1',
            status: EventParticipationStatus.Attending,
          }),
        ),
      ]);
      db.eventOccurrence.findMany.mockResolvedValue([makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' })]);
      db.eventAvailabilityVote.findMany.mockResolvedValue([
        { occurrenceId: 'occ-1', attendeeId: 'att-1', response: AvailabilityResponse.Available },
        // An attendee the attendee read did not return.
        { occurrenceId: 'occ-1', attendeeId: 'att-2', response: AvailabilityResponse.Unavailable },
        // An occurrence the occurrence read did not return.
        { occurrenceId: 'occ-2', attendeeId: 'att-1', response: AvailabilityResponse.Maybe },
      ] as EventAvailabilityVote[]);

      const summary = await service.getAvailabilitySummary('event-1');

      expect(summary.eligibleVoters).toBe(1);
      expect(summary.occurrences).toEqual([
        expect.objectContaining({
          occurrenceId: 'occ-1',
          available: 1,
          maybe: 0,
          unavailable: 0,
          totalVotes: 1,
          pendingVotes: 0,
          participationRate: 1,
          voters: [{ attendeeId: 'att-1', response: AvailabilityResponse.Available, eligible: true }],
        }),
      ]);
    });

    // A voter not attending keeps their vote, listed and marked as not
    // counting; no count includes it, and they are no eligible voter.
    it('lists the vote of an attendee not attending without counting it', async () => {
      db.eventAttendee.findMany.mockResolvedValue([
        withVoteGrant(
          makeEventAttendee({ id: 'att-1', eventId: 'event-1', status: EventParticipationStatus.Attending }),
        ),
        withVoteGrant(
          makeEventAttendee({ id: 'att-2', eventId: 'event-1', status: EventParticipationStatus.NotAttending }),
        ),
        withVoteGrant(makeEventAttendee({ id: 'att-3', eventId: 'event-1', status: EventParticipationStatus.Maybe })),
      ]);
      db.eventOccurrence.findMany.mockResolvedValue([makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' })]);
      db.eventAvailabilityVote.findMany.mockResolvedValue([
        { occurrenceId: 'occ-1', attendeeId: 'att-1', response: AvailabilityResponse.Available },
        { occurrenceId: 'occ-1', attendeeId: 'att-2', response: AvailabilityResponse.Unavailable },
      ] as EventAvailabilityVote[]);

      const summary = await service.getAvailabilitySummary('event-1');

      expect(summary.eligibleVoters).toBe(2);
      expect(summary.attendees.byStatus).toEqual({ attending: 1, invited: 0, maybe: 1, notAttending: 1 });
      expect(summary.occurrences).toEqual([
        expect.objectContaining({
          available: 1,
          unavailable: 0,
          totalVotes: 1,
          pendingVotes: 1,
          participationRate: 0.5,
          voters: [
            { attendeeId: 'att-1', response: AvailabilityResponse.Available, eligible: true },
            { attendeeId: 'att-2', response: AvailabilityResponse.Unavailable, eligible: false },
          ],
        }),
      ]);
    });

    // #759: a spectator or event moderator attends, but their event role can't vote
    // on dates. A vote one of them cast under an earlier role is listed, and
    // counts toward nothing.
    it('counts no spectator or event moderator among the eligible voters, and marks their vote as not counting (#759)', async () => {
      db.eventAttendee.findMany.mockResolvedValue([
        withVoteGrant(
          makeEventAttendee({ id: 'att-1', eventId: 'event-1', status: EventParticipationStatus.Attending }),
        ),
        {
          ...makeEventAttendee({ id: 'att-2', eventId: 'event-1', status: EventParticipationStatus.Attending }),
          role: makeVoterRole(false),
        } as EventAttendee,
      ]);
      db.eventOccurrence.findMany.mockResolvedValue([makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' })]);
      db.eventAvailabilityVote.findMany.mockResolvedValue([
        { occurrenceId: 'occ-1', attendeeId: 'att-1', response: AvailabilityResponse.Available },
        { occurrenceId: 'occ-1', attendeeId: 'att-2', response: AvailabilityResponse.Available },
      ] as EventAvailabilityVote[]);

      const summary = await service.getAvailabilitySummary('event-1');

      expect(summary.eligibleVoters).toBe(1);
      expect(summary.occurrences).toEqual([
        expect.objectContaining({
          available: 1,
          totalVotes: 1,
          pendingVotes: 0,
          participationRate: 1,
          voters: [
            { attendeeId: 'att-1', response: AvailabilityResponse.Available, eligible: true },
            { attendeeId: 'att-2', response: AvailabilityResponse.Available, eligible: false },
          ],
        }),
      ]);
    });

    // Each entry carries a date, so it says whether the date is live, worked
    // out on one clock for the whole summary, as the date's own read does
    // (#1747).
    it('gives each date its live state and end, on the server setting (#1747)', async () => {
      const hour = 60 * 60 * 1000;
      const openedAt = new Date(Date.now() - hour);
      const startDate = new Date(Date.now() + hour);
      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6 } as never);
      db.eventOccurrence.findMany.mockResolvedValue([
        makeEventOccurrence({
          id: 'occ-1',
          eventId: 'event-1',
          startDate,
          endDate: new Date(Date.now() + 2 * hour),
          openedAt,
        }),
        makeEventOccurrence({ id: 'occ-2', eventId: 'event-1' }),
      ]);

      const summary = await service.getAvailabilitySummary('event-1');

      expect(db.systemSetting.findFirst).toHaveBeenCalledTimes(1);
      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
      // The hours count from the open, not the start (#1747).
      expect(summary.occurrences).toEqual([
        expect.objectContaining({
          occurrenceId: 'occ-1',
          liveState: 'Live',
          endsAt: new Date(openedAt.getTime() + 6 * hour),
        }),
        expect.objectContaining({ occurrenceId: 'occ-2', liveState: 'NotOpen', endsAt: null }),
      ]);
    });

    it("reads each attendee's role grant for the availability vote (#759)", async () => {
      await service.getAvailabilitySummary('event-1');

      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining(AVAILABILITY_GRANT_SELECT),
        }),
      );
    });
  });

  // Each answers the 404 the event's read gives, and writes nothing (#1065).
  describe('a write on a deleted event, or one whose household is deleted (#1065)', () => {
    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1' } as never);
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        eventId: 'event-1',
        status: OccurrenceStatus.Proposed,
        startDate: null,
        endDate: null,
      } as EventOccurrence);
      db.event.count.mockResolvedValue(0);
    });

    // A transition already holds the event's row FOR NO KEY UPDATE, so it
    // checks under that lock rather than taking a share first: two
    // transitions each holding a share and waiting to raise it would wait on
    // each other.
    it.each([
      { name: 'confirmOccurrence', from: OccurrenceStatus.Proposed },
      { name: 'declineOccurrence', from: OccurrenceStatus.Proposed },
      { name: 'cancelOccurrence', from: OccurrenceStatus.Confirmed },
    ] as const)("$name refuses it under the event's row lock (#1065)", async ({ name, from }) => {
      db.eventOccurrence.findUnique.mockResolvedValue({
        id: 'occ-1',
        eventId: 'event-1',
        status: from,
        startDate: null,
        endDate: null,
      } as EventOccurrence);

      await expect(service[name]('event-1', 'occ-1')).rejects.toBeInstanceOf(NotFoundException);

      const lock = db.$queryRaw.mock.calls.findIndex(([query]) =>
        /^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/.test(rawQueryText(query)),
      );
      expect(lock).toBe(0);
      expect(db.$queryRaw.mock.calls.some(([query]) => /FOR SHARE$/.test(rawQueryText(query)))).toBe(false);
      expect(db.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', ...liveEventWhere() } });
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.event.count.mock.invocationCallOrder[0]);
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // The event's 404, raised under the lock, is the route's answer (#238).
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("submitAvailability refuses it under the event's row lock (#1065)", async () => {
      await expect(
        service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available }),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(rawQueryText(db.$queryRaw.mock.calls[0][0])).toMatch(/^SELECT id FROM events WHERE id = \? FOR SHARE$/);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.event.count.mock.invocationCallOrder[0]);
      expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  // The event takes no change to its dates until its host reopens or
  // unarchives it. The event answers before the date does: its cancel or
  // archive is usually why the date can't change (#956).
  describe('a write on a cancelled or archived event (#956)', () => {
    const AT = new Date('2026-06-01T12:00:00.000Z');
    const HOUR = 60 * 60 * 1000;

    const CANCELLED = { stamp: { cancelledAt: AT }, code: 'EVENT_CANCELLED' };
    const ARCHIVED = { stamp: { archivedAt: AT }, code: 'EVENT_ARCHIVED' };

    /** A date as every read finds it: undated, so it hasn't passed, unless a test says otherwise. */
    const dateIs = (status: OccurrenceStatus, overrides: Partial<EventOccurrence> = {}) => {
      const row = makeEventOccurrence({
        id: 'occ-1',
        eventId: 'event-1',
        status,
        startDate: null,
        endDate: null,
        ...overrides,
      });
      db.eventOccurrence.findUnique.mockResolvedValue(row);
      db.$queryRaw.mockImplementation(((query: unknown) =>
        Promise.resolve(/FROM event_occurrences/.test(rawQueryText(query)) ? [row] : [])) as never);
    };

    /** Each write, from a date in a status that would take it. */
    const writes = [
      {
        name: 'addOccurrence',
        from: OccurrenceStatus.Proposed,
        run: () => service.addOccurrence('event-1', { label: 'Day 1' }),
      },
      {
        name: 'updateOccurrence',
        from: OccurrenceStatus.Proposed,
        run: () => service.updateOccurrence('event-1', 'occ-1', { label: 'x' }),
      },
      {
        name: 'removeOccurrence',
        from: OccurrenceStatus.Proposed,
        run: () => service.removeOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'confirmOccurrence',
        from: OccurrenceStatus.Proposed,
        run: () => service.confirmOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'declineOccurrence',
        from: OccurrenceStatus.Proposed,
        run: () => service.declineOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'cancelOccurrence',
        from: OccurrenceStatus.Confirmed,
        run: () => service.cancelOccurrence('event-1', 'occ-1'),
      },
      {
        name: 'submitAvailability',
        from: OccurrenceStatus.Proposed,
        run: () => service.submitAvailability('event-1', 'occ-1', { response: AvailabilityResponse.Available }),
      },
    ];

    const write = (name: string) => writes.filter((candidate) => candidate.name === name)[0].run;

    const expectRefused = async (run: () => Promise<unknown>, code: string) => {
      await expect(run()).rejects.toMatchObject({ status: Http.BadRequest, code });

      expect(db.eventOccurrence.create).not.toHaveBeenCalled();
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(db.eventOccurrence.delete).not.toHaveBeenCalled();
      expect(db.eventAvailabilityVote.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // The refusal is the route's answer, not a failure (#238).
      expect(errorLog).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      db.eventAttendee.findUnique.mockResolvedValue({ id: 'att-1' } as never);
    });

    describe.each([
      ['cancelled', CANCELLED],
      ['archived', ARCHIVED],
    ])('%s', (_state, { stamp, code }) => {
      it.each(writes)('refuses $name (#956)', async ({ from, run }) => {
        dateIs(from);
        db.event.findUnique.mockResolvedValue(eventRow(stamp));

        await expectRefused(run, code);
      });

      it.each(writes)(
        'refuses $name when the event changes while it waits for the lock (#956)',
        async ({ from, run }) => {
          dateIs(from);
          eventChangesAtLock(stamp);

          await expectRefused(run, code);
          expect(db.$queryRaw).toHaveBeenCalled();
        },
      );
    });

    it.each(['confirmOccurrence', 'submitAvailability'])(
      'answers for the archived event before a date that has passed: %s (#956)',
      async (name) => {
        dateIs(OccurrenceStatus.Proposed, { startDate: new Date(Date.now() - HOUR) });
        db.event.findUnique.mockResolvedValue(eventRow(ARCHIVED.stamp));

        await expectRefused(write(name), ARCHIVED.code);
      },
    );

    it.each([
      ['confirmOccurrence', OccurrenceStatus.Declined],
      ['declineOccurrence', OccurrenceStatus.Declined],
      ['submitAvailability', OccurrenceStatus.Declined],
      ['cancelOccurrence', OccurrenceStatus.Cancelled],
    ])(
      'answers for the cancelled event before the status its cancel left the date in: %s on a %s date (#956)',
      async (name, left) => {
        dateIs(left);
        db.event.findUnique.mockResolvedValue(eventRow(CANCELLED.stamp));

        await expectRefused(write(name), CANCELLED.code);
      },
    );

    // OCCURRENCE_ENDED tells the host to reopen the date, which the archive
    // wouldn't let them do.
    it('answers for the archived event before a date that has ended (#956)', async () => {
      dateIs(OccurrenceStatus.Confirmed, {
        startDate: new Date(Date.now() - 20 * HOUR),
        endDate: new Date(Date.now() - 16 * HOUR),
        openedAt: new Date(Date.now() - 20 * HOUR),
        endedAt: new Date(Date.now() - 15 * HOUR),
      });
      db.event.findUnique.mockResolvedValue(eventRow(ARCHIVED.stamp));

      await expectRefused(
        () => service.updateOccurrence('event-1', 'occ-1', { endDate: new Date(Date.now() + 24 * HOUR) }),
        ARCHIVED.code,
      );
    });

    // A Confirmed date has to be cancelled before it is removed, which a
    // cancelled or archived event wouldn't allow either.
    it('answers for the archived event before a Confirmed date that must be cancelled first (#956)', async () => {
      dateIs(OccurrenceStatus.Confirmed);
      db.event.findUnique.mockResolvedValue(eventRow(ARCHIVED.stamp));

      await expectRefused(write('removeOccurrence'), ARCHIVED.code);
    });

    // A read within the ceiling finds nothing, and one without it finds the
    // date, so the caller's grant doesn't reach it.
    it.each<[string, () => Promise<unknown>]>([
      ['an edit of its label', () => service.updateOccurrence('event-1', 'occ-1', { label: 'x' })],
      ['a new start', () => service.updateOccurrence('event-1', 'occ-1', { startDate: new Date(Date.now() + HOUR) })],
      ['a removal', () => service.removeOccurrence('event-1', 'occ-1')],
      ['a confirm', () => service.confirmOccurrence('event-1', 'occ-1')],
    ])('answers 403 to a change the caller may not make on an archived event: %s (#956)', async (_what, run) => {
      const row = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1', status: OccurrenceStatus.Proposed });
      db.eventOccurrence.findUnique.mockImplementation((async ({ where }: { where: object }) =>
        'AND' in where ? null : row) as never);
      db.event.findUnique.mockResolvedValue(eventRow(ARCHIVED.stamp));

      await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
      expect(db.eventOccurrence.update).not.toHaveBeenCalled();
      expect(db.eventOccurrence.delete).not.toHaveBeenCalled();
    });

    it('answers 403 to a vote the caller may not cast on an archived event (#956)', async () => {
      dateIs(OccurrenceStatus.Proposed);
      db.event.findUnique.mockResolvedValue(eventRow(ARCHIVED.stamp));
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(write('submitAvailability')()).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('propagates the ForbiddenException raised on empty conditions', async () => {
    db.event.count.mockResolvedValue(1);
    abilityService.getCurrentResourceConditions.mockImplementation(() => {
      throw new ForbiddenException();
    });

    await expect(service.getOccurrences('event-1', paginationQuery({ limit: 10 }))).rejects.toThrow(ForbiddenException);
  });
});

/** An attendee whose event role holds the availability vote, as the summary reads them (#759). */
function withVoteGrant(attendee: EventAttendee): EventAttendee {
  return { ...attendee, role: makeVoterRole() } as EventAttendee;
}
