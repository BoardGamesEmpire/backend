import type { Event } from '@bge/database';
import {
  Action,
  EventChatAccess,
  EventParticipationStatus,
  EventSchedulingMode,
  EventStatus,
  FriendshipStatus,
  HUMAN_USER_WHERE,
  liveEventWhere,
  OccurrenceOverrideScope,
  OccurrenceStatus,
  PlatformType,
  PlayEditing,
  Prisma,
  QuotaPeriod,
  QuotaScope,
  Reach,
  ResourceType,
  showsProfileTo,
  VoteThresholdType,
} from '@bge/database';
import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import { t } from '@bge/i18n';
import type { InviteCreation, OutstandingInviteRevocation } from '@bge/invites';
import { InviteService } from '@bge/invites';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { QuotaRefusal, QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import { DefaultPaginationQueryDto } from '@bge/shared';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  makeEvent,
  makeEventOccurrence,
  makeEventOccurrencePolicy,
  makeEventPolicy,
  MOCK_ACTING_USER_ID,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import { WebhookEventType } from '@bge/webhooks';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { browseEventScope } from './browse-event-scope';
import { ChatStandingService } from './chat/read-position/chat-standing.service';
import { EVENT_CREATE_ATTENDEE_INCLUDE } from './constants/event-create-include.constant';
import type { CreateEventDto } from './dto/create-event.dto';
import { ListEventsQueryDto } from './dto/list-events.query.dto';
import { EventService } from './event.service';
import { EventCreatedEvent, EventDeletedEvent, EventUpdatedEvent } from './events/event.events';
import { EventInviteService } from './invite/event-invite.service';
import { toLiveClock } from './occurrence/live-state';
import { POLICY_VIEW_INCLUDE } from './policy/policy-view';
import { EVENT_ATTENDANCE_SELECT } from './utils/event-attendance.util';
import { EVENT_STATUS_DATE_SELECT } from './utils/event-status.util';
import { upcomingDateWhere, upcomingEventWhere } from './utils/upcoming-events.util';

const COND = { id: 'sentinel-condition' };

/** What a check answers when the user's quota is full, down to what the 402 reads. */
const REFUSAL: QuotaRefusal = {
  allowed: false,
  scope: QuotaScope.User,
  currentUsage: 1n,
  limit: 1n,
  period: QuotaPeriod.Day,
  nextPlaceAt: null,
  softOverage: false,
  constraints: [],
  softOverages: [],
};

/** What the invites lib hands back for one invite the create sends, its domain events tagged with the invitee. */
const inviteCreationFor = (inviteeId: string): InviteCreation =>
  ({
    invite: { id: `invite-${inviteeId}` },
    event: { eventName: 'invite.created', subjectId: `invite-${inviteeId}` },
    expired: [{ eventName: 'invite.expired', subjectId: `expired-${inviteeId}` }],
  }) as never;

const OWN_RSVP_DATE = new Date('2026-10-30T12:00:00Z');

/** The acting user's attendee row on an event, as the attendance read selects it (#867). */
const ownAttendeeRow = (eventId: string) => ({
  id: `attendee-${eventId}`,
  eventId,
  status: EventParticipationStatus.Attending,
  rsvpDate: OWN_RSVP_DATE,
  role: { role: { name: 'EventHost' } },
});

/** A confirmed date a day from now, which makes an event Scheduled (#795). */
const futureDate = () =>
  makeEventOccurrence({
    eventId: 'event-1',
    status: OccurrenceStatus.Confirmed,
    startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    endDate: null,
  });

/**
 * An event as a create or an update reads it back: with every date of the
 * event, which its status is worked out from (#795).
 */
const withDates = <T extends Event>(event: T, occurrences: ReturnType<typeof makeEventOccurrence>[] = []) => ({
  ...event,
  occurrences,
});

/** A policy row as a read with the view's embed returns it: its lists as join rows. */
const withPolicyJoinRows = <T extends object>(policy: T) => ({
  ...policy,
  allowedPlatformTypes: [{ platformType: PlatformType.Tabletop }],
  allowedPlatforms: [{ platformId: 'plat-2' }, { platformId: 'plat-1' }],
  allowedCategories: [{ categoryId: 'cat-1' }],
});

/** The policy as it is served: the row with its lists as plain, sorted lists. */
const asPolicyView = <T extends object>(policy: T) => ({
  ...policy,
  allowedPlatformTypes: [PlatformType.Tabletop],
  allowedPlatformIds: ['plat-1', 'plat-2'],
  allowedCategoryIds: ['cat-1'],
});

describe('EventService', () => {
  let service: EventService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUsers'>>;
  let emitter: { emit: jest.Mock };
  let invites: jest.Mocked<Pick<InviteService, 'revokeOutstandingWithin' | 'createWithin' | 'emit'>>;
  let quotas: jest.Mocked<Pick<QuotaService, 'emitSoftOverages' | 'take'>>;
  let chatStandings: jest.Mocked<Pick<ChatStandingService, 'read'>>;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    permissions = { invalidateUsers: jest.fn().mockResolvedValue(undefined) };
    emitter = { emit: jest.fn() };
    invites = {
      revokeOutstandingWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      createWithin: jest
        .fn()
        .mockImplementation((_tx: unknown, { inviteeId }: { inviteeId: string }) =>
          Promise.resolve(inviteCreationFor(inviteeId)),
        ),
      emit: jest.fn(),
    };
    quotas = { emitSoftOverages: jest.fn(), take: jest.fn().mockResolvedValue([]) };
    chatStandings = { read: jest.fn().mockResolvedValue(new Map()) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        EventService,
        // The REAL invite writer, so the create's invitees meet the checks an
        // invite route's do (#742).
        EventInviteService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the list actually runs.
        ScopeComposer,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
        { provide: InviteService, useValue: invites },
        { provide: QuotaService, useValue: quotas },
        { provide: ChatStandingService, useValue: chatStandings },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(EventService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    // Every invitee is a person unless a test says otherwise. The invite
    // checks' other reads find no row: the default policy and preference,
    // and no friendship.
    db.user.findUnique.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve({ id: args.where.id })) as never);
    // The invite names its invitee as the event's list shows them, and offers
    // the participant role by its id (#742).
    db.user.findUniqueOrThrow.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve({ id: args.where.id, username: args.where.id, profile: null })) as never);
    db.role.findUnique.mockImplementation(((args: { where: { name: string } }) =>
      Promise.resolve({ id: `role-${args.where.name}` })) as never);

    // An event has no dates unless a test gives it some, so its status read
    // finds none (#795), and no policy unless a test gives it one.
    db.eventOccurrence.findMany.mockResolvedValue([]);
    db.eventPolicy.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * #512. `GET /events` used to take the caller's ceiling as its answer set, so
   * one route returned a plain user the events they attend, a household member
   * every event in their households, a friend their friends' `Friends`-visible
   * events, and staff every event on the server, with `total` scoped the same
   * way. It now declares its own set, the events the caller is an attendee of
   * whatever their RSVP, and the ceiling only clips it. The by-id read is
   * unchanged, so an event dropped from the list is narrowed out of it, not
   * withdrawn.
   *
   * `Event`'s envelope is guarded, so a regression that stops this read
   * composing answers 500 at the envelope rather than returning too much. That
   * is why the first test pins the composer call itself.
   */
  describe('getEvents, as a converted event list', () => {
    const read = (init: Record<string, unknown> = {}) =>
      service.getEvents(
        plainToInstance(ListEventsQueryDto, { limit: 20, ...init }, { enableImplicitConversion: true }),
      );

    beforeEach(() => {
      unwrapTransaction(db);
      db.event.findMany.mockResolvedValue([]);
      db.event.count.mockResolvedValue(0);
      db.eventAttendee.findMany.mockResolvedValue([]);
    });

    it('asks the composer for its where clause, declaring the events the caller is an attendee of', async () => {
      await read();

      // A row a host removed keeps no role, so its event is not the caller's.
      // An archived event is left out unless asked for (#795).
      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, {
        ...liveEventWhere(),
        archivedAt: null,
        attendees: { some: { userId: MOCK_ACTING_USER_ID, removedAt: null } },
      });
    });

    // A household delete stamps only the household, so an attendee who isn't
    // a member would still list the event through their attendee row.
    it('lists only events whose household is live, through the shared liveness clause (#992)', async () => {
      await read();

      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, expect.objectContaining(liveEventWhere()));
    });

    it('lists archived events too when asked to (#795)', async () => {
      await read({ includeArchived: 'true' });

      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, {
        ...liveEventWhere(),
        attendees: { some: { userId: MOCK_ACTING_USER_ID, removedAt: null } },
      });
    });

    // Each row's status comes from every one of its dates, read with no
    // ceiling, while the dates it serves are read under the occurrence
    // ceiling (#795, #1026).
    it('serves each row with the status its dates give it (#795)', async () => {
      db.event.findMany.mockResolvedValue([makeEvent({ id: 'event-1' }), makeEvent({ id: 'event-2' })] as never);
      db.eventOccurrence.findMany.mockResolvedValue([futureDate()] as never);

      const { rows } = await read();

      expect(rows.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: 'event-1', status: EventStatus.Scheduled },
        { id: 'event-2', status: EventStatus.Planning },
      ]);
    });

    // #1026. The rows' dates and policies are read apart from the events, each
    // under its own type's ceiling, bound to the page's events, as
    // `GET /events/:id` reads them.
    it("reads the page's dates and policies under their own ceilings (#1026)", async () => {
      db.event.findMany.mockResolvedValue([makeEvent({ id: 'event-1' }), makeEvent({ id: 'event-2' })] as never);

      await read();

      expect(db.event.findMany).toHaveBeenCalledWith(expect.not.objectContaining({ include: expect.anything() }));
      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, {
        eventId: { in: ['event-1', 'event-2'] },
      });
      expect(compose).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read, {
        eventId: { in: ['event-1', 'event-2'] },
      });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
        where: { eventId: { in: ['event-1', 'event-2'] }, AND: [COND] },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      expect(db.eventPolicy.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: { in: ['event-1', 'event-2'] }, AND: [COND] } }),
      );
    });

    // Each embedded date carries its live state, and a live one puts its
    // event on, on one clock read in the page's transaction (#1747).
    it('serves each embedded date with its live state, and a row Ongoing while one of its dates is live (#1747)', async () => {
      const opened = { ...futureDate(), openedAt: new Date(Date.now() - 60 * 60 * 1000) };
      db.event.findMany.mockResolvedValue([makeEvent({ id: 'event-1' })] as never);
      db.eventOccurrence.findMany.mockResolvedValue([opened] as never);

      const { rows } = await read();

      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
      expect(rows[0].status).toBe(EventStatus.Ongoing);
      expect(rows[0].occurrences).toEqual([expect.objectContaining({ id: opened.id, liveState: 'Live' })]);
    });

    // Asking is not enough: the query has to use the answer. The ceiling stays
    // ANDed in, because for an `apiKey` actor it carries the key ∩ owner floor.
    // `liveEventWhere` stays because a soft delete keeps the attendee rows, and
    // a household delete stamps only the household, so the attendance clause
    // alone still matches a deleted event or a deleted household's (#992).
    it('queries with the composed clause, the ceiling clipping its scope rather than supplying it', async () => {
      await read();

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Event, Action.read);
      expect(db.event.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            ...liveEventWhere(),
            archivedAt: null,
            attendees: { some: { userId: MOCK_ACTING_USER_ID, removedAt: null } },
            AND: [COND],
          },
        }),
      );
    });

    // #372: one snapshot for rows and count, and the count has to see the same
    // clause, or `total` describes a population the caller is not paged through.
    it('counts through the same where as the rows, in one REPEATABLE READ transaction', async () => {
      db.event.count.mockResolvedValue(12);

      const page = await read();

      const [findManyArgs] = db.event.findMany.mock.calls[0] as [{ where: unknown }];
      expect(db.event.count).toHaveBeenCalledWith({ where: findManyArgs.where });
      expect(page).toEqual({ rows: [], total: 12 });

      // Interactive, because the attendance read needs the page's ids (#867).
      const [operations, options] = db.$transaction.mock.calls[0] as unknown as [unknown, unknown];
      expect(operations).toEqual(expect.any(Function));
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    /**
     * #867. Each row says how the acting user attends. The ceiling goes in the read's
     * top-level `where`, the only place a deny-all ceiling is enforced (#559).
     */
    it("reads the acting user's own attendee rows on the page, under the attendee ceiling (#867)", async () => {
      db.event.findMany.mockResolvedValue([
        { ...makeEvent({ id: 'event-1' }), occurrences: [] },
        { ...makeEvent({ id: 'event-2' }), occurrences: [] },
      ] as never);

      await read();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        removedAt: null,
        eventId: { in: ['event-1', 'event-2'] },
      });
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: {
          userId: MOCK_ACTING_USER_ID,
          removedAt: null,
          eventId: { in: ['event-1', 'event-2'] },
          AND: [COND],
        },
        select: EVENT_ATTENDANCE_SELECT,
      });
    });

    it('gives each row its own attendance, and null where the read found none (#867)', async () => {
      db.event.findMany.mockResolvedValue([
        { ...makeEvent({ id: 'event-1' }), occurrences: [] },
        { ...makeEvent({ id: 'event-2' }), occurrences: [] },
      ] as never);
      db.eventAttendee.findMany.mockResolvedValue([ownAttendeeRow('event-2')] as never);

      const { rows } = await read();

      expect(rows.map(({ id, attendance }) => ({ id, attendance }))).toEqual([
        { id: 'event-1', attendance: null },
        {
          id: 'event-2',
          attendance: {
            attendeeId: 'attendee-event-2',
            status: EventParticipationStatus.Attending,
            role: 'EventHost',
            rsvpDate: OWN_RSVP_DATE,
            chat: null,
          },
        },
      ]);
    });

    // Read on the page's transaction, so a count describes the snapshot of its row.
    it("gives each attended row the caller's standing in its event chat (#1550)", async () => {
      const tx = createMockDatabaseService();
      tx.event.findMany.mockResolvedValue([
        { ...makeEvent({ id: 'event-1' }), occurrences: [] },
        { ...makeEvent({ id: 'event-2' }), occurrences: [] },
      ] as never);
      tx.event.count.mockResolvedValue(2);
      tx.eventOccurrence.findMany.mockResolvedValue([]);
      tx.eventPolicy.findMany.mockResolvedValue([]);
      tx.eventAttendee.findMany.mockResolvedValue([ownAttendeeRow('event-2')] as never);
      db.$transaction.mockImplementation((cb) => cb(tx));
      chatStandings.read.mockResolvedValue(
        new Map([['event-2', { lastReadSequence: 3, unreadCount: 1, chatMutedAt: null }]]),
      );

      const { rows } = await read();

      expect(chatStandings.read).toHaveBeenCalledTimes(1);
      const [client, eventIds] = chatStandings.read.mock.calls[0];
      expect(client).toBe(tx);
      expect(eventIds).toEqual(['event-2']);
      expect(rows.map(({ id, attendance }) => [id, attendance?.chat])).toEqual([
        ['event-1', undefined],
        ['event-2', { lastReadSequence: 3, unreadCount: 1, chatMutedAt: null }],
      ]);
    });

    it('makes no attendee read for an empty page (#867)', async () => {
      await read();

      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    // PROVISIONAL (#395). "The events I attend" has no meaning for an actor
    // with no user behind it, and the refusal must stay one: an empty page
    // would tell a client it attends nothing. The key is the read's own, not
    // the write-flavoured one `getActingUserId` throws.
    it('refuses an actor kind with no user behind it rather than answering an empty page', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await read().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.event.findMany).not.toHaveBeenCalled();
    });
  });

  /**
   * #962. The upcoming events the acting user can read and has no attendee row
   * on. The list declares its own set, the browse scope, so elevated users are
   * listed the same kind of set as everyone, and the ceiling only limits it
   * (#512, #365).
   * The paging itself is `pageUpcomingEvents`', pinned in its own spec.
   */
  describe('browseEvents (#962)', () => {
    const NOW = new Date('2026-11-01T12:00:00Z');
    let groupBy: jest.Mock;

    const browse = (init: Record<string, unknown> = {}) =>
      service.browseEvents(
        plainToInstance(DefaultPaginationQueryDto, { limit: 20, ...init }, { enableImplicitConversion: true }),
      );

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      unwrapTransaction(db);
      groupBy = db.eventOccurrence.groupBy as unknown as jest.Mock;
      groupBy.mockResolvedValue([]);
      db.event.count.mockResolvedValue(0);
    });

    afterEach(() => jest.useRealTimers());

    it('asks the composer for its where clause, declaring the browse scope', async () => {
      await browse();

      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, browseEventScope(MOCK_ACTING_USER_ID));
    });

    // Asking is not enough: the page has to use the answer. The ceiling stays
    // ANDed in, because for an `apiKey` actor it carries the key ∩ owner floor.
    it('pages through the composed clause, the ceiling limiting it rather than supplying it', async () => {
      await browse({ page: 2 });

      const composed = { ...browseEventScope(MOCK_ACTING_USER_ID), AND: [COND] };
      const upcoming = { AND: [upcomingEventWhere(toLiveClock(null, NOW)), composed] };
      const standing = { AND: [{ ...liveEventWhere(), cancelledAt: null, archivedAt: null }, composed] };
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Event, Action.read);
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...upcomingDateWhere(toLiveClock(null, NOW)), event: { is: standing } },
          skip: 20,
          take: 20,
        }),
      );
      expect(db.event.count).toHaveBeenCalledWith({ where: upcoming });
    });

    // #867. The scope leaves out every event the acting user has a row on, so this
    // read finds nothing, and a row says so with `null` rather than no field.
    it('gives an upcoming row null attendance, through the same read as the other lists (#867)', async () => {
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([{ ...makeEvent({ id: 'event-1' }), occurrences: [futureDate()] }] as never);
      db.eventAttendee.findMany.mockResolvedValue([]);

      const { rows } = await browse();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        removedAt: null,
        eventId: { in: ['event-1'] },
      });
      expect(rows.map(({ id, attendance }) => ({ id, attendance }))).toEqual([{ id: 'event-1', attendance: null }]);
    });

    // PROVISIONAL (#395), as on `GET /events`: "the events I could join" has
    // no meaning for an actor with no user behind it, and an empty page would
    // tell a client there are none.
    it('refuses an actor kind with no user behind it rather than answering an empty page', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await browse().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(groupBy).not.toHaveBeenCalled();
    });
  });

  /**
   * #506. A household's upcoming events, whoever is asking. The scope names
   * the household; the upcoming-events filter says the events are live, which
   * matters because the liveness guard passes an actor who can't read
   * `Household` and a household delete stamps only the household (#992).
   */
  describe('getHouseholdEvents (#506)', () => {
    const NOW = new Date('2026-11-01T12:00:00Z');
    const SCOPE = { householdId: 'household-1' };
    let groupBy: jest.Mock;

    const list = (init: Record<string, unknown> = {}) =>
      service.getHouseholdEvents(
        'household-1',
        plainToInstance(DefaultPaginationQueryDto, { limit: 20, ...init }, { enableImplicitConversion: true }),
      );

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      unwrapTransaction(db);
      groupBy = db.eventOccurrence.groupBy as unknown as jest.Mock;
      groupBy.mockResolvedValue([]);
      db.event.count.mockResolvedValue(0);
      db.eventAttendee.findMany.mockResolvedValue([]);
    });

    afterEach(() => jest.useRealTimers());

    it('asks the composer for its where clause, naming the household', async () => {
      await list();

      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, SCOPE);
    });

    it("pages through the composed clause under the upcoming-events filter, which keeps a deleted household's events out (#992)", async () => {
      await list({ page: 2 });

      const composed = { ...SCOPE, AND: [COND] };
      const standing = { AND: [{ ...liveEventWhere(), cancelledAt: null, archivedAt: null }, composed] };
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...upcomingDateWhere(toLiveClock(null, NOW)), event: { is: standing } },
          skip: 20,
          take: 20,
        }),
      );
      expect(db.event.count).toHaveBeenCalledWith({
        where: { AND: [upcomingEventWhere(toLiveClock(null, NOW)), composed] },
      });
    });

    it("reads the acting user's own attendee rows on the page (#867)", async () => {
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([{ ...makeEvent({ id: 'event-1' }), occurrences: [futureDate()] }] as never);
      db.eventAttendee.findMany.mockResolvedValue([ownAttendeeRow('event-1')] as never);

      const { rows } = await list();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        removedAt: null,
        eventId: { in: ['event-1'] },
      });
      expect(rows[0].attendance?.attendeeId).toBe('attendee-event-1');
    });

    // This route isn't first-person: the household names the set, so an actor
    // with no user gets the same list rather than a refusal, as on
    // `users/:userId/game-collections` (#514). A where on `userId: null` would
    // match the rows of attendees with no account, so it makes no attendance read.
    it('lists for an actor with no user, with null attendance and no attendee read', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([{ ...makeEvent({ id: 'event-1' }), occurrences: [futureDate()] }] as never);

      const { rows } = await list();

      expect(rows.map(({ id, attendance }) => ({ id, attendance }))).toEqual([{ id: 'event-1', attendance: null }]);
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });
  });

  // #485. Another user's upcoming events: the ones they created, never the
  // ones they attend, which would say where they go (#560).
  describe('getUserEvents (#485)', () => {
    const NOW = new Date('2026-11-01T12:00:00Z');
    /** The path user's events, while their profile is open to the acting user (#1909). */
    const SCOPE = { createdById: 'user-2', createdBy: { is: showsProfileTo(MOCK_ACTING_USER_ID) } };
    let groupBy: jest.Mock;

    const list = (init: Record<string, unknown> = {}) =>
      service.getUserEvents(
        'user-2',
        plainToInstance(DefaultPaginationQueryDto, { limit: 20, ...init }, { enableImplicitConversion: true }),
      );

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      unwrapTransaction(db);
      groupBy = db.eventOccurrence.groupBy as unknown as jest.Mock;
      groupBy.mockResolvedValue([]);
      db.event.count.mockResolvedValue(0);
      db.eventAttendee.findMany.mockResolvedValue([]);
    });

    afterEach(() => jest.useRealTimers());

    it('asks the composer for the events the user created, under the Event read ceiling', async () => {
      await list();

      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, SCOPE);
    });

    it('pages through the composed clause under the upcoming-events filter, soonest first', async () => {
      await list({ page: 2 });

      const composed = { ...SCOPE, AND: [COND] };
      const standing = { AND: [{ ...liveEventWhere(), cancelledAt: null, archivedAt: null }, composed] };
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...upcomingDateWhere(toLiveClock(null, NOW)), event: { is: standing } },
          skip: 20,
          take: 20,
        }),
      );
      expect(db.event.count).toHaveBeenCalledWith({
        where: { AND: [upcomingEventWhere(toLiveClock(null, NOW)), composed] },
      });
    });

    it("gives each row the acting user's own attendance, not the target's", async () => {
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([{ ...makeEvent({ id: 'event-1' }), occurrences: [futureDate()] }] as never);
      db.eventAttendee.findMany.mockResolvedValue([ownAttendeeRow('event-1')] as never);

      const { rows } = await list();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        removedAt: null,
        eventId: { in: ['event-1'] },
      });
      expect(rows[0].attendance?.attendeeId).toBe('attendee-event-1');
    });

    it("reads each row's dates and policy under their own ceilings (#1026)", async () => {
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([makeEvent({ id: 'event-1' })] as never);

      await list();

      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: { in: ['event-1'] } });
      expect(compose).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read, { eventId: { in: ['event-1'] } });
    });

    // The path names the user, so an actor with no user of its own lists too.
    it('lists for an actor with no user, with null attendance and no attendee read', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });
      groupBy.mockResolvedValue([{ eventId: 'event-1' }]);
      db.event.findMany.mockResolvedValue([{ ...makeEvent({ id: 'event-1' }), occurrences: [futureDate()] }] as never);

      const { rows } = await list();

      expect(rows.map(({ id, attendance }) => ({ id, attendance }))).toEqual([{ id: 'event-1', attendance: null }]);
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
      // With no user, only a Public profile is open to it (#1909).
      expect(compose).toHaveBeenCalledWith(ResourceType.Event, Action.read, {
        ...SCOPE,
        createdBy: { is: showsProfileTo(null) },
      });
    });
  });

  /**
   * #560. The event read embedded its occurrences, attendees and policy, so
   * each went to whoever could read the event: a friend of the host, or a
   * household guest, got every attendee. Each is now a read of its own, with
   * its type's ceiling in that read's top-level `where`, the only place a
   * deny-all ceiling is enforced (#559).
   */
  describe('getEventById', () => {
    const event = makeEvent({ id: 'event-1' });

    beforeEach(() => {
      db.event.findUnique.mockResolvedValue(event);
      db.eventOccurrence.findMany.mockResolvedValue([]);
      db.eventAttendee.findMany.mockResolvedValue([]);
      db.eventPolicy.findUnique.mockResolvedValue(null);
      db.eventOccurrencePolicy.findMany.mockResolvedValue([]);
    });

    it('reads an event by id only while its household is live (#992)', async () => {
      await service.getEventById('event-1');

      expect(db.event.findUnique).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'event-1', ...liveEventWhere() }),
      });
    });

    // Exact, so an embed put back on the event read fails here.
    it('reads the event under its own ceiling, embedding nothing', async () => {
      await service.getEventById('event-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Event, Action.read);
      expect(db.event.findUnique).toHaveBeenCalledWith({ where: { id: 'event-1', ...liveEventWhere(), AND: [COND] } });
    });

    it("reads the occurrences and attendees as the event's lists, each composed with its own type's ceiling", async () => {
      await service.getEventById('event-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: 'event-1' });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: [COND] },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });

      // Without the attendees a host removed.
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        eventId: 'event-1',
        removedAt: null,
      });
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', removedAt: null, AND: [COND] },
        include: {
          user: { select: { id: true, username: true, profile: { select: { avatarUrl: true, displayName: true } } } },
          role: { include: { role: { select: { id: true, name: true } } } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });

    it("reads the event's policy under the policy ceiling", async () => {
      await service.getEventById('event-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read);
      expect(db.eventPolicy.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: [COND] },
        include: POLICY_VIEW_INCLUDE,
      });
    });

    it("serves the policy's allowed lists as ids (#1268)", async () => {
      const policy = makeEventPolicy('event-1');
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);

      const detail = await service.getEventById('event-1');

      expect(detail.policy).toEqual(asPolicyView(policy));
    });

    it('serves each part as its own read returned it, under the keys the embed used', async () => {
      const occurrence = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' });
      const policy = makeEventPolicy('event-1');
      db.eventOccurrence.findMany.mockResolvedValueOnce([occurrence]);
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);

      await expect(service.getEventById('event-1')).resolves.toEqual({
        ...event,
        status: EventStatus.Planning,
        occurrences: [{ ...occurrence, liveState: 'NotOpen', endsAt: null }],
        attendees: [],
        policy: asPolicyView(policy),
        occurrencePolicies: [],
        attendance: null,
      });
    });

    it("serves each date's overrides beside the event's policy (#1211)", async () => {
      const policy = makeEventPolicy('event-1', { occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly });
      const dayOne = makeEventOccurrencePolicy('occ-1', { platformsUnrestricted: true });
      const dayTwo = makeEventOccurrencePolicy('occ-2', { maxAttendees: 4 });
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);
      db.eventOccurrence.findMany.mockResolvedValueOnce([
        makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' }),
        makeEventOccurrence({ id: 'occ-2', eventId: 'event-1' }),
      ]);
      db.eventOccurrencePolicy.findMany.mockResolvedValue([
        withPolicyJoinRows(dayOne),
        withPolicyJoinRows(dayTwo),
      ] as never);

      const detail = await service.getEventById('event-1');

      expect(db.eventOccurrencePolicy.findMany).toHaveBeenCalledWith({
        where: { occurrence: { eventId: 'event-1' } },
        include: POLICY_VIEW_INCLUDE,
        // In the dates' own order, as `occurrences` is.
        orderBy: [{ occurrence: { sortOrder: 'asc' } }, { occurrence: { id: 'asc' } }],
      });
      expect(detail.policy?.occurrenceOverrideScope).toBe(OccurrenceOverrideScope.TightenOnly);
      expect(detail.occurrencePolicies).toEqual([asPolicyView(dayOne), asPolicyView(dayTwo)]);
      expect(detail.occurrencePolicies[0].platformsUnrestricted).toBe(true);
    });

    it("serves no date overrides to a reader who cannot read the event's policy (#1211)", async () => {
      db.eventPolicy.findUnique.mockResolvedValue(null);
      db.eventOccurrencePolicy.findMany.mockResolvedValue([
        withPolicyJoinRows(makeEventOccurrencePolicy('occ-1', { maxAttendees: 4 })),
      ] as never);

      const detail = await service.getEventById('event-1');

      expect(detail.policy).toBeNull();
      expect(detail.occurrencePolicies).toEqual([]);
    });

    it("serves no date overrides for a date the caller isn't served, though they can read the policy (#1211)", async () => {
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(makeEventPolicy('event-1')) as never);
      db.eventOccurrence.findMany.mockResolvedValueOnce([]);
      db.eventOccurrencePolicy.findMany.mockResolvedValue([
        withPolicyJoinRows(makeEventOccurrencePolicy('occ-1', { maxAttendees: 4 })),
      ] as never);

      const detail = await service.getEventById('event-1');

      expect(detail.policy).not.toBeNull();
      expect(detail.occurrencePolicies).toEqual([]);
    });

    it('a date that overrides one field serves that field alone, the rest null (#1211)', async () => {
      const policy = makeEventPolicy('event-1');
      const override = makeEventOccurrencePolicy('occ-1', { maxAttendees: 6 });
      db.eventOccurrence.findMany.mockResolvedValueOnce([makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' })]);
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);
      db.eventOccurrencePolicy.findMany.mockResolvedValue([withPolicyJoinRows(override)] as never);

      const [served] = (await service.getEventById('event-1')).occurrencePolicies;

      expect(served.maxAttendees).toBe(6);
      expect(served.allowSpectators).toBeNull();
      expect(served.gameAdditionMode).toBeNull();
      expect(served.voteThresholdValue).toBeNull();
    });

    /**
     * #867. The acting user's own row is a read of its own rather than a search of
     * `attendees`, because #404 may cap that embed and a search would then give
     * some attendees `null`.
     */
    it("reads the acting user's own attendee row under the attendee ceiling, and serves it (#867)", async () => {
      db.eventAttendee.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([ownAttendeeRow('event-1')] as never);

      const detail = await service.getEventById('event-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        userId: MOCK_ACTING_USER_ID,
        removedAt: null,
        eventId: { in: ['event-1'] },
      });
      expect(db.eventAttendee.findMany).toHaveBeenLastCalledWith({
        where: { userId: MOCK_ACTING_USER_ID, removedAt: null, eventId: { in: ['event-1'] }, AND: [COND] },
        select: EVENT_ATTENDANCE_SELECT,
      });
      expect(detail.attendance).toEqual({
        attendeeId: 'attendee-event-1',
        status: EventParticipationStatus.Attending,
        role: 'EventHost',
        rsvpDate: OWN_RSVP_DATE,
        chat: null,
      });
    });

    it('gives an acting user with no row of their own null attendance (#867)', async () => {
      const detail = await service.getEventById('event-1');

      expect(detail.attendance).toBeNull();
      expect(chatStandings.read).not.toHaveBeenCalled();
    });

    it("serves the caller's standing in the event chat on their attendance (#1550)", async () => {
      db.eventAttendee.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([ownAttendeeRow('event-1')] as never);
      chatStandings.read.mockResolvedValue(
        new Map([['event-1', { lastReadSequence: 3, unreadCount: 1, chatMutedAt: null }]]),
      );

      const detail = await service.getEventById('event-1');

      expect(chatStandings.read).toHaveBeenCalledWith(db, ['event-1']);
      expect(detail.attendance?.chat).toEqual({ lastReadSequence: 3, unreadCount: 1, chatMutedAt: null });
    });

    // `EventAttendee.userId` is nullable, so a where on `userId: null` would
    // match the row of an attendee with no account and hand a plugin a stranger's
    // attendance. `GET /events/:id` admits actors with no user, so the read is
    // skipped.
    it('makes no attendance read for an actor with no user, whose where would match attendees with no account (#867)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const detail = await service.getEventById('event-1');

      expect(detail.attendance).toBeNull();
      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { eventId: 'event-1', removedAt: null, AND: [COND] } }),
      );
      expect(batchTransactionCall(db).operations).toHaveLength(7);
    });

    // An actor whose occurrence ceiling clips the dates still gets the
    // event's own status: it is a fact about the event, not about the dates
    // they may list.
    it('works out the status from every date, not only the dates the actor may read (#795)', async () => {
      db.eventOccurrence.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([futureDate()]);

      const detail = await service.getEventById('event-1');

      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1' },
        select: EVENT_STATUS_DATE_SELECT,
      });
      expect(detail.occurrences).toEqual([]);
      expect(detail.status).toBe(EventStatus.Scheduled);
    });

    // A date opened ahead of its start is live, and puts its event on: the
    // served date and the status are worked out on one clock, whose auto-end
    // hours come from the same snapshot. The hours count from the open, not
    // the start (#1747).
    it('serves each date with its live state, and reads the event Ongoing while one is live (#1747)', async () => {
      const hour = 60 * 60 * 1000;
      const openedAt = new Date(Date.now() - hour);
      const opened = makeEventOccurrence({
        id: 'occ-1',
        eventId: 'event-1',
        startDate: new Date(Date.now() + hour),
        endDate: new Date(Date.now() + 2 * hour),
        openedAt,
      });
      db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6 } as never);
      db.eventOccurrence.findMany.mockResolvedValueOnce([opened]).mockResolvedValueOnce([opened]);

      const detail = await service.getEventById('event-1');

      expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
        select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
      });
      expect(detail.occurrences).toEqual([
        { ...opened, liveState: 'Live', endsAt: new Date(openedAt.getTime() + 6 * hour) },
      ]);
      expect(detail.status).toBe(EventStatus.Ongoing);
    });

    it('takes the eight reads, the auto-end hours among them, from one REPEATABLE READ snapshot (#1211, #1747)', async () => {
      await service.getEventById('event-1');

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(8);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    it('throws NotFound when the event is not visible', async () => {
      db.event.findUnique.mockResolvedValue(null);
      await expect(service.getEventById('event-1')).rejects.toThrow(NotFoundException);
    });

    // The standing is read after the batch, so a 404 costs none, even where
    // the caller has a row on the event they can't read (#1550).
    it('reads no chat standing on a 404', async () => {
      db.event.findUnique.mockResolvedValue(null);
      db.eventAttendee.findMany.mockResolvedValue([ownAttendeeRow('event-1')] as never);

      await expect(service.getEventById('event-1')).rejects.toThrow(NotFoundException);

      expect(chatStandings.read).not.toHaveBeenCalled();
    });
  });

  /**
   * #731. Both writes take the event's row FOR NO KEY UPDATE first and read
   * the row again under the lock, as the lifecycle transitions do (#795). A
   * write that loses a race to a delete then finds the row deleted and answers
   * 404, as a request arriving after the delete would.
   */
  describe('updateEvent and deleteEvent under the event row lock (#731)', () => {
    /** The transaction's client, apart from `db`, so a write outside the transaction can't pass for one inside it. */
    let tx: MockDatabaseService;

    /** The row the lock-then-read finds. */
    let row: Event | null;

    // The service's log lines by level: a refusal the route is specified to
    // give logs nothing at error level, and a failure still does (#238).
    let errorLog: jest.SpyInstance;
    let debugLog: jest.SpyInstance;

    const dependentRecordNotFound = () =>
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
        code: 'P2025',
        clientVersion: 'test',
      });

    afterEach(() => {
      errorLog.mockRestore();
      debugLog.mockRestore();
    });

    beforeEach(() => {
      errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      tx = createMockDatabaseService();
      db.$transaction.mockImplementation((async (callback: (client: MockDatabaseService) => Promise<unknown>) => {
        const result = await callback(tx);

        // Nothing is told of a change before it commits.
        expect(emitter.emit).not.toHaveBeenCalled();

        return result;
      }) as never);

      // A read outside the transaction would find the event live, as a
      // request that loses the race found it before it queued. So only a read
      // under the lock can answer 404 or give the before-snapshot.
      db.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1', title: 'Read before the lock' }));
      db.event.count.mockResolvedValue(1);

      row = makeEvent({ id: 'event-1' });
      tx.$queryRaw.mockResolvedValue([]);
      // The lock reads through `liveEventWhere`, so a deleted row reads as
      // none, as the database would answer it (#992).
      tx.event.findUnique.mockImplementation(((args: { where: Prisma.EventWhereUniqueInput }) =>
        Promise.resolve(args.where.deletedAt === null && row?.deletedAt ? null : row)) as never);
      // The caller's update ceiling reaches the event.
      tx.event.count.mockResolvedValue(1);
      tx.event.update.mockImplementation(((args: { data: Partial<Event> }) =>
        Promise.resolve(withDates({ ...(row as Event), ...args.data }))) as never);
    });

    describe.each([
      {
        name: 'updateEvent',
        run: () => service.updateEvent('event-1', { title: 'New' } as never),
        forbidden: () => t('common.forbidden.update'),
        refused: 'Updating event with ID event-1: the scoped write matched no row',
        failed: 'Error updating event with ID event-1: db down',
      },
      {
        name: 'deleteEvent',
        run: () => service.deleteEvent('event-1'),
        forbidden: () => t('common.forbidden.delete'),
        refused: 'Deleting event with ID event-1: the scoped write matched no row',
        failed: 'Error deleting event with ID event-1: db down',
      },
    ])('$name', ({ run, forbidden, refused, failed }) => {
      it('locks the event row FOR NO KEY UPDATE before reading it', async () => {
        await run();

        const [[lock]] = tx.$queryRaw.mock.calls;
        expect(rawQueryText(lock)).toMatch(/^SELECT id FROM events WHERE id = \? FOR NO KEY UPDATE$/);
        expect((lock as Prisma.Sql).values).toEqual(['event-1']);
        expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.event.findUnique.mock.invocationCallOrder[0]);
        expect(tx.event.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
          tx.event.update.mock.invocationCallOrder[0],
        );
      });

      it('answers 404 for an event deleted before the lock was granted, and writes nothing', async () => {
        row = makeEvent({ id: 'event-1', deletedAt: new Date() });

        await expect(run()).rejects.toThrow(new NotFoundException(t('errors.event.not_found', { id: 'event-1' })));
        expect(tx.event.update).not.toHaveBeenCalled();
        expect(db.event.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        // The 404 it raised is the route's answer, not a failure (#238).
        expect(errorLog).not.toHaveBeenCalled();
      });

      it('answers 404 when the row is gone', async () => {
        row = null;

        await expect(run()).rejects.toThrow(new NotFoundException(t('errors.event.not_found', { id: 'event-1' })));
        expect(tx.event.update).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      });

      // The write repeats what the read under the lock found, so a write that
      // finds no row was refused by the ceiling alone.
      it('requires the event still live in the write, beside the ceiling', async () => {
        await run();

        expect(tx.event.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'event-1', ...liveEventWhere(), AND: [COND] } }),
        );
      });

      it('still answers 403 when the ceiling refuses the live row, logged at debug (#238)', async () => {
        tx.event.update.mockRejectedValue(dependentRecordNotFound());

        await expect(run()).rejects.toThrow(new ForbiddenException(forbidden()));
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(debugLog).toHaveBeenCalledWith(refused);
        expect(errorLog).not.toHaveBeenCalled();
      });

      it('still logs an unexpected failure with its message and stack, and rethrows it unchanged (#238)', async () => {
        const failure = new Error('db down');
        tx.event.update.mockRejectedValue(failure);

        await expect(run()).rejects.toBe(failure);
        expect(errorLog).toHaveBeenCalledWith(failed, failure.stack);
      });
    });

    // Only a client error is a refusal: a 5xx `HttpException` is a server
    // failure, and still gets the error log (#238).
    it('updateEvent logs a 5xx HttpException as a failure', async () => {
      const failure = new InternalServerErrorException();
      tx.event.update.mockRejectedValue(failure);

      await expect(service.updateEvent('event-1', { title: 'New' } as never)).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(`Error updating event with ID event-1: ${failure.message}`, failure.stack);
    });

    // A PATCH queued behind another write records the state that write left.
    it('updateEvent takes the audit before-snapshot from the row read under the lock', async () => {
      row = makeEvent({ id: 'event-1', title: 'Locked read' });

      await service.updateEvent('event-1', { title: 'New' } as never);

      const [, emitted] = emitter.emit.mock.calls.find(([name]) => name === EventUpdatedEvent.eventName) ?? [];
      expect(emitted?.before).toEqual({ id: 'event-1', title: 'Locked read' });
    });

    it('updateEvent → update', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'New' })));

      await service.updateEvent('event-1', { title: 'New' } as never);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.Event,
        Action.update,
        'title',
      );
      expect(tx.event.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'event-1', AND: [COND] }) }),
      );
    });

    // Read with no field, the ceiling took every update permission on Event,
    // the cancel and archive permissions among them, whose fields leave the
    // patch's columns out. A key scoped to only one of those could then edit
    // the event (#1295).
    describe('the update ceiling, per column the patch sends (#1295)', () => {
      const TITLE_COND = { title: 'ceiling' };
      const LOCATION_COND = { location: 'ceiling' } as never;

      beforeEach(() => {
        abilityService.getCurrentResourceConditions.mockImplementation(((
          type: ResourceType,
          action: Action,
          field?: string,
        ) => {
          if (type !== ResourceType.Event || action !== Action.update) {
            return [COND];
          }

          // An equal clause, but not the same object, as each read builds its own.
          if (field === 'title' || field === 'description') {
            return [{ ...TITLE_COND }];
          }

          if (field === 'location') {
            return [LOCATION_COND];
          }

          return [{ OR: [] }];
        }) as never);
      });

      it('reads the ceiling once for each column sent, never with no column (#1295)', async () => {
        await service.updateEvent('event-1', { title: 'New', location: 'Hall' } as never);

        const eventUpdateCalls = abilityService.getCurrentResourceConditions.mock.calls.filter(
          ([type, action]) => type === ResourceType.Event && action === Action.update,
        );
        expect(eventUpdateCalls).toEqual([
          [ResourceType.Event, Action.update, 'title'],
          [ResourceType.Event, Action.update, 'location'],
        ]);
      });

      it('holds the count and the write to every column ceiling at once (#1295)', async () => {
        await service.updateEvent('event-1', { title: 'New', location: 'Hall' } as never);

        expect(tx.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', AND: [TITLE_COND, LOCATION_COND] } });
        expect(tx.event.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'event-1', ...liveEventWhere(), AND: [TITLE_COND, LOCATION_COND] },
          }),
        );
      });

      // The catalog binds every column to the same permissions, so the
      // columns mostly yield one clause. Repeated, it would only grow the WHERE.
      it('keeps a clause the columns share once (#1295)', async () => {
        await service.updateEvent('event-1', { title: 'New', description: 'Same ceiling', location: 'Hall' } as never);

        expect(tx.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', AND: [TITLE_COND, LOCATION_COND] } });
        expect(tx.event.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'event-1', ...liveEventWhere(), AND: [TITLE_COND, LOCATION_COND] },
          }),
        );
      });

      // No permission covers `url` here, so its ceiling is deny-all, and the
      // event can't fall under it however the title's ceiling reaches it.
      it('answers 403 when no permission covers a column the patch sends, and writes nothing (#1295)', async () => {
        tx.event.count.mockImplementation((({ where }: { where: { AND: unknown[] } }) =>
          Promise.resolve(where.AND.some((clause) => JSON.stringify(clause) === '{"OR":[]}') ? 0 : 1)) as never);

        await expect(
          service.updateEvent('event-1', { title: 'New', url: 'https://example.com' } as never),
        ).rejects.toThrow(new ForbiddenException(t('common.forbidden.update')));
        expect(tx.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', AND: [TITLE_COND, { OR: [] }] } });
        expect(tx.event.update).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    // The answer used to carry the policy row whole (`include.policy`), which a
    // writer who may update the event but not read its policy would then see.
    it('reads the policy it answers with under the policy read ceiling (#796)', async () => {
      const policy = makeEventPolicy('event-1');
      tx.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);

      const updated = await service.updateEvent('event-1', { title: 'New' } as never);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read);
      expect(tx.eventPolicy.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: [COND] },
        include: POLICY_VIEW_INCLUDE,
      });
      expect(tx.event.update.mock.calls[0][0].include).not.toHaveProperty('policy');
      expect(tx.event.update.mock.invocationCallOrder[0]).toBeLessThan(
        tx.eventPolicy.findUnique.mock.invocationCallOrder[0],
      );
      expect(updated.policy).toEqual(asPolicyView(policy));
    });

    it('answers a null policy when the ceiling hides it, and the write still lands (#796)', async () => {
      tx.eventPolicy.findUnique.mockResolvedValue(null);

      const updated = await service.updateEvent('event-1', { title: 'New' } as never);

      expect(tx.event.update).toHaveBeenCalled();
      expect(updated.policy).toBeNull();
    });

    it('updateEvent emits an EventUpdatedEvent carrying the changed subset', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'New' })));

      await service.updateEvent('event-1', { title: 'New' } as never);

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(EventUpdatedEvent.eventName);
      expect(emitted).toBeInstanceOf(EventUpdatedEvent);
      expect(emitted.action).toBe('update');
      expect(emitted.subjectId).toBe('event-1');
      expect(emitted.before).toEqual({ id: 'event-1', title: 'Old' });
      expect(emitted.after).toEqual({ id: 'event-1', title: 'New' });
    });

    // #538. Names only: `data` is copied verbatim to a URL the subscriber
    // controls, and Event carries a `location` that may be a home address. A
    // receiver reads the values with its own credentials.
    it('updateEvent sends event.event.updated.v1 naming the changed columns, never their values', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old', householdId: 'hh-1' });
      tx.event.update.mockResolvedValue(
        withDates(makeEvent({ id: 'event-1', title: 'New', location: '12 Home Street', householdId: 'hh-1' })),
      );

      await service.updateEvent('event-1', { title: 'New', location: '12 Home Street' } as never);

      // No occurrenceId: two updates to one event are different occurrences,
      // and nothing here names one stably (#127).
      expect(emitter.emit).toHaveBeenCalledWith(WebhookEventType.EventUpdated, {
        subjectId: 'event-1',
        householdId: 'hh-1',
        data: { eventId: 'event-1', householdId: 'hh-1', changedFields: ['title', 'location'] },
      });
      expect(emitter.emit.mock.calls.find(([name]) => name === WebhookEventType.EventUpdated)?.[1]).not.toHaveProperty(
        'occurrenceId',
        expect.anything(),
      );
    });

    it('updateEvent names only the columns whose values changed, not every key the patch sent', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old', location: 'Same Hall' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'New', location: 'Same Hall' })));

      await service.updateEvent('event-1', { title: 'New', location: 'Same Hall' } as never);

      const [, sent] = emitter.emit.mock.calls.find(([name]) => name === WebhookEventType.EventUpdated) ?? [];
      expect(sent?.data.changedFields).toEqual(['title']);
    });

    it('writes no audit event when the patch re-sends stored values (#728)', async () => {
      row = makeEvent({ id: 'event-1', title: 'Same', location: 'Hall' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'Same', location: 'Hall' })));

      await service.updateEvent('event-1', { title: 'Same', location: 'Hall' } as never);

      expect(emitter.emit).not.toHaveBeenCalledWith(EventUpdatedEvent.eventName, expect.anything());
    });

    it('audits only the changed column when one of two sent changed (#728)', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old', location: 'Hall' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'New', location: 'Hall' })));

      await service.updateEvent('event-1', { title: 'New', location: 'Hall' } as never);

      const [, emitted] = emitter.emit.mock.calls.find(([name]) => name === EventUpdatedEvent.eventName) ?? [];
      expect(Object.keys(emitted.before)).toEqual(['id', 'title']);
      expect(Object.keys(emitted.after)).toEqual(['id', 'title']);
    });

    it('updateEvent sends no webhook when the patch changes no value', async () => {
      // A form that re-sends what it loaded would otherwise post "updated" to
      // every subscriber for a change that never happened.
      row = makeEvent({ id: 'event-1', title: 'Same' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'Same' })));

      await service.updateEvent('event-1', { title: 'Same' } as never);

      expect(emitter.emit).not.toHaveBeenCalledWith(WebhookEventType.EventUpdated, expect.anything());
    });

    // From the dates the update reads back, with no read after the commit: a
    // failed one would report a patch that happened as one that didn't.
    it('updateEvent serves the status worked out from the dates it reads back (#795)', async () => {
      row = makeEvent({ id: 'event-1', title: 'Old' });
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'New' }), [futureDate()]));

      const updated = await service.updateEvent('event-1', { title: 'New' } as never);

      expect(tx.eventOccurrence.findMany).not.toHaveBeenCalled();
      expect(db.eventOccurrence.findMany).not.toHaveBeenCalled();
      expect(updated.status).toBe(EventStatus.Scheduled);
    });

    describe('a switch to Fixed (#796)', () => {
      it('refuses a switch to Fixed while two dates are in play (#796)', async () => {
        row = makeEvent({ id: 'event-1', schedulingMode: EventSchedulingMode.MultiDay });
        tx.eventOccurrence.count.mockResolvedValue(2);

        await expect(
          service.updateEvent('event-1', { schedulingMode: EventSchedulingMode.Fixed } as never),
        ).rejects.toMatchObject({
          response: { code: 'EVENT_FIXED_MODE_TOO_MANY_DATES' },
          status: 400,
        });

        expect(tx.eventOccurrence.count).toHaveBeenCalledWith({
          where: { eventId: 'event-1', status: { in: [OccurrenceStatus.Proposed, OccurrenceStatus.Confirmed] } },
        });
        expect(tx.event.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('allows a switch to Fixed with one date in play and any number of cancelled ones (#796)', async () => {
        row = makeEvent({ id: 'event-1', schedulingMode: EventSchedulingMode.MultiDay });
        tx.eventOccurrence.count.mockResolvedValue(1);

        await service.updateEvent('event-1', { schedulingMode: EventSchedulingMode.Fixed } as never);

        expect(tx.event.update).toHaveBeenCalled();
      });

      it('counts the dates under the lock, after the grant is checked and before the update (#796)', async () => {
        row = makeEvent({ id: 'event-1', schedulingMode: EventSchedulingMode.Poll });
        tx.eventOccurrence.count.mockResolvedValue(1);

        await service.updateEvent('event-1', { schedulingMode: EventSchedulingMode.Fixed } as never);

        expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.event.count.mock.invocationCallOrder[0]);
        expect(tx.event.count.mock.invocationCallOrder[0]).toBeLessThan(
          tx.eventOccurrence.count.mock.invocationCallOrder[0],
        );
        expect(tx.eventOccurrence.count.mock.invocationCallOrder[0]).toBeLessThan(
          tx.event.update.mock.invocationCallOrder[0],
        );
      });

      // The route's guard passes anyone holding update:event on any event. The
      // grant is checked against this event's row before the dates are
      // counted, so a caller it doesn't reach gets 403, never a 400 that tells
      // them how many dates in play this event has (#796).
      it('answers 403 to a caller outside the update ceiling before counting the dates (#796)', async () => {
        row = makeEvent({ id: 'event-1', schedulingMode: EventSchedulingMode.MultiDay });
        tx.event.count.mockResolvedValue(0);
        tx.eventOccurrence.count.mockResolvedValue(2);

        await expect(
          service.updateEvent('event-1', { schedulingMode: EventSchedulingMode.Fixed } as never),
        ).rejects.toThrow(new ForbiddenException(t('common.forbidden.update')));

        expect(tx.event.count).toHaveBeenCalledWith({ where: { id: 'event-1', AND: [COND] } });
        expect(tx.eventOccurrence.count).not.toHaveBeenCalled();
        expect(tx.event.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it.each([
        ['the mode is unchanged', EventSchedulingMode.Fixed, { schedulingMode: EventSchedulingMode.Fixed }],
        ['the switch is to another mode', EventSchedulingMode.Fixed, { schedulingMode: EventSchedulingMode.Poll }],
        ['the patch leaves the mode alone', EventSchedulingMode.MultiDay, { title: 'New' }],
      ])('does not count dates when %s', async (_name, stored, patch) => {
        row = makeEvent({ id: 'event-1', schedulingMode: stored });

        await service.updateEvent('event-1', patch as never);

        expect(tx.eventOccurrence.count).not.toHaveBeenCalled();
        expect(tx.event.update).toHaveBeenCalled();
      });
    });

    describe('updateEvent on a cancelled or archived event (#956)', () => {
      const AT = new Date('2026-06-01T12:00:00.000Z');

      it('refuses an archived event, and writes nothing (#956)', async () => {
        row = makeEvent({ id: 'event-1', archivedAt: AT });

        await expect(service.updateEvent('event-1', { title: 'New' } as never)).rejects.toMatchObject({
          status: 400,
          code: 'EVENT_ARCHIVED',
        });

        expect(tx.event.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalled();
      });

      // Its host may be putting it right before reopening it.
      it('still edits a cancelled event (#956)', async () => {
        row = makeEvent({ id: 'event-1', cancelledAt: AT });

        await service.updateEvent('event-1', { title: 'New' } as never);

        expect(tx.event.update).toHaveBeenCalled();
      });

      it("answers 403, not the event's state, to a caller outside the update ceiling (#956)", async () => {
        row = makeEvent({ id: 'event-1', archivedAt: AT });
        tx.event.count.mockResolvedValue(0);

        await expect(service.updateEvent('event-1', { title: 'New' } as never)).rejects.toThrow(
          new ForbiddenException(t('common.forbidden.update')),
        );
      });
    });

    it('rejects an empty update patch', async () => {
      await expect(service.updateEvent('event-1', {} as never)).rejects.toThrow(BadRequestException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('deleteEvent → delete (soft)', async () => {
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1' })));

      await service.deleteEvent('event-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Event, Action.delete);
      expect(tx.event.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ deletedAt: expect.any(Date) }) }),
      );
    });

    it('deleteEvent emits an EventDeletedEvent (before-only)', async () => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      tx.event.update.mockResolvedValue(
        withDates(makeEvent({ id: 'event-1', title: 'Doomed', createdById: 'user-1' })),
      );

      await service.deleteEvent('event-1');

      const [name, emitted] = emitter.emit.mock.calls[0];
      expect(name).toBe(EventDeletedEvent.eventName);
      expect(emitted).toBeInstanceOf(EventDeletedEvent);
      expect(emitted.action).toBe('delete');
      expect(emitted.subjectId).toBe('event-1');
      expect(emitted.before).toEqual(expect.objectContaining({ id: 'event-1', title: 'Doomed' }));
      expect(emitted.after).toBeNull();
      expect(emitted.actingUserId).toBe('user-1');
    });

    it('deleteEvent sends event.event.deleted.v1 with ids only, keyed on the event', async () => {
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'Doomed', householdId: null })));

      await service.deleteEvent('event-1');

      // An event is deleted once (nothing restores one), so its id names the
      // occurrence and a re-emit dedups to one delivery while the first is still
      // queued.
      expect(emitter.emit).toHaveBeenCalledWith(WebhookEventType.EventDeleted, {
        subjectId: 'event-1',
        householdId: null,
        occurrenceId: 'event-1',
        data: { eventId: 'event-1', householdId: null },
      });
    });

    // An open invite to a deleted event would admit its invitee to nothing, so
    // the delete revokes them in its own transaction, after the event's lock:
    // the lock order is the event's row, then invites. The invitees hear of it
    // only once the delete has committed (#742).
    it('deleteEvent revokes outstanding invites and emits after commit (#742)', async () => {
      const revoked = [{ eventName: 'invite.revoked' }, { eventName: 'invite.revoked' }] as never;
      invites.revokeOutstandingWithin.mockImplementation(((client: unknown) => {
        expect(client).toBe(tx);
        expect(tx.$queryRaw).toHaveBeenCalled();
        expect(invites.emit).not.toHaveBeenCalled();

        return Promise.resolve({ count: 2, events: revoked } satisfies OutstandingInviteRevocation);
      }) as never);

      await service.deleteEvent('event-1');

      expect(invites.revokeOutstandingWithin).toHaveBeenCalledWith(tx, { eventId: 'event-1' });
      expect(invites.emit).toHaveBeenCalledWith(revoked);
    });

    it('deleteEvent revokes no invite when the delete is refused (#742)', async () => {
      tx.event.update.mockRejectedValue(dependentRecordNotFound());

      await expect(service.deleteEvent('event-1')).rejects.toThrow(ForbiddenException);

      expect(invites.emit).not.toHaveBeenCalled();
    });

    // The dates ride on the delete's own update, inside the transaction that
    // holds the event's row lock, so no date write commits between the delete
    // and the read, and a failed read rolls the delete back.
    it('deleteEvent serves the status the event had from the dates its update reads back (#795)', async () => {
      tx.event.update.mockResolvedValue(withDates(makeEvent({ id: 'event-1' }), [futureDate()]));

      const deleted = await service.deleteEvent('event-1');

      expect(deleted).toEqual(expect.objectContaining({ id: 'event-1', status: EventStatus.Scheduled }));
      expect(deleted).not.toHaveProperty('occurrences');
      expect(tx.event.update).toHaveBeenCalledWith(
        expect.objectContaining({ include: { occurrences: { select: EVENT_STATUS_DATE_SELECT } } }),
      );
      expect(tx.eventOccurrence.findMany).not.toHaveBeenCalled();
      expect(db.eventOccurrence.findMany).not.toHaveBeenCalled();
    });
  });

  // From every date, read after the commit with no ceiling, as the event read
  // works it out (#795, #1026).
  it('createEvent serves the status worked out from every date it reads back (#795)', async () => {
    unwrapTransaction(db);
    db.event.create.mockResolvedValue(makeEvent({ id: 'event-1' }));
    db.eventOccurrence.findMany.mockResolvedValue([futureDate()]);

    const created = await service.createEvent({ title: 'X' } as CreateEventDto);

    expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
      where: { eventId: 'event-1' },
      select: EVENT_STATUS_DATE_SELECT,
    });
    expect(created.status).toBe(EventStatus.Scheduled);
  });

  // The write takes no read ceiling and reads nothing back; the answer's
  // parts are read after it, each under its own (#1026).
  it('createEvent writes with no read ceiling, and reads its answer under the read ceilings (#1026)', async () => {
    unwrapTransaction(db);
    db.event.create.mockResolvedValue(makeEvent({ id: 'event-1', title: 'X' }));

    await service.createEvent({ title: 'X' } as CreateEventDto);

    expect(db.event.create).toHaveBeenCalledWith(expect.not.objectContaining({ include: expect.anything() }));
    expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: 'event-1' });
    expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
      eventId: 'event-1',
      removedAt: null,
    });
    expect(db.eventPolicy.findUnique).toHaveBeenCalledWith({
      where: { eventId: 'event-1', AND: [COND] },
      include: POLICY_VIEW_INCLUDE,
    });
  });

  // The route's policy check judges a create by type alone, so it passes
  // every user: `create:event` exists for all of them. Which household the
  // event joins is what decides it, and only the service knows that.
  it('createEvent checks the create against the household the event would join', async () => {
    unwrapTransaction(db);
    db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
    db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', householdId: 'hh-1' })));

    await service.createEvent({ title: 'X', householdId: 'hh-1' } as CreateEventDto);

    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.Event, {
      householdId: 'hh-1',
    });
  });

  // The ability check passes on a graph that can predate a soft-delete, and
  // the site Owner's passes for any household. The lock inside the write is
  // what finds the household dead.
  it('createEvent answers 404 and writes nothing when the household is not live at the write', async () => {
    unwrapTransaction(db);
    db.$queryRaw.mockResolvedValue([] as never);

    await expect(service.createEvent({ title: 'X', householdId: 'hh-gone' } as CreateEventDto)).rejects.toThrow(
      NotFoundException,
    );
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it('createEvent names a null household for an event outside any household', async () => {
    // Not omitted: the matcher reads a missing field as `null`, so a subject
    // without it would pass as an event outside any household whatever the
    // write named.
    unwrapTransaction(db);
    db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1' })));

    await service.createEvent({ title: 'X' } as CreateEventDto);

    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.create, ResourceType.Event, {
      householdId: null,
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('createEvent refuses before writing when the instance check denies', async () => {
    abilityService.assertCurrentActorCan.mockImplementation(() => {
      throw new ForbiddenException();
    });

    await expect(service.createEvent({ title: 'X', householdId: 'hh-2' } as CreateEventDto)).rejects.toThrow(
      ForbiddenException,
    );
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.event.create).not.toHaveBeenCalled();
  });

  describe('whom createEvent may invite (#546)', () => {
    beforeEach(() => {
      unwrapTransaction(db);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', createdById: 'user-1' })));
      // The event the create just wrote is live under its own share lock.
      db.event.count.mockResolvedValue(1);
      abilityService.getActingUserId.mockReturnValue('user-1');
    });

    /** That the create failed whole: no invite written, and nothing announced. */
    const expectNothingSent = () => {
      expect(db.event.create).not.toHaveBeenCalled();
      expect(invites.createWithin).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    };

    // The invitees are checked before the event is written (#1934).
    it('answers 404 for an invitee id that names no person, and the create fails whole', async () => {
      db.user.findUnique.mockImplementation(((args: { where: { id: string } }) =>
        Promise.resolve(args.where.id === 'ghost' ? null : { id: args.where.id })) as never);

      await expect(
        service.createEvent({ title: 'X', inviteUserIds: ['ghost', 'user-2'] } as CreateEventDto),
      ).rejects.toThrow(NotFoundException);
      expect(db.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ghost', ...HUMAN_USER_WHERE } }),
      );
      expectNothingSent();
    });

    it("answers 403 for an invitee the server's event policy keeps out, and the create fails whole", async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        householdInviteePolicy: Reach.Public,
        eventInviteePolicy: Reach.Friends,
      } as never);

      await expect(service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto)).rejects.toThrow(
        ForbiddenException,
      );
      expectNothingSent();
    });

    it("lets in an invitee the server's household policy alone would keep out", async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        householdInviteePolicy: Reach.Friends,
        eventInviteePolicy: Reach.Public,
      } as never);

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(invites.createWithin).toHaveBeenCalledWith(db, expect.objectContaining({ inviteeId: 'user-2' }));
    });

    it("reads the invitee's preference for events, not for households", async () => {
      db.userPreferences.findFirst.mockResolvedValue({
        allowHouseholdInvitesFrom: Reach.Private,
        allowEventInvitesFrom: Reach.Public,
      } as never);

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(invites.createWithin).toHaveBeenCalledTimes(1);

      db.userPreferences.findFirst.mockResolvedValue({
        allowHouseholdInvitesFrom: Reach.Public,
        allowEventInvitesFrom: Reach.Private,
      } as never);

      await expect(service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto)).rejects.toThrow(
        ForbiddenException,
      );
      expect(invites.createWithin).toHaveBeenCalledTimes(1);
    });

    it("lets in a friend under the server's Friends policy", async () => {
      db.systemSetting.findUnique.mockResolvedValue({ eventInviteePolicy: Reach.Friends } as never);
      db.friendship.findFirst.mockResolvedValue({ status: FriendshipStatus.Accepted } as never);

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(invites.createWithin).toHaveBeenCalled();
    });

    // The event's own settings and words, not the household's (#496).
    it("lets in a friend of a friend under the server's FriendsOfFriends event policy", async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        householdInviteePolicy: Reach.Friends,
        eventInviteePolicy: Reach.FriendsOfFriends,
      } as never);
      db.user.count.mockResolvedValue(1);

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(invites.createWithin).toHaveBeenCalled();
    });

    it("refuses someone no friend links under the server's FriendsOfFriends event policy, in its own words", async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        householdInviteePolicy: Reach.Public,
        eventInviteePolicy: Reach.FriendsOfFriends,
      } as never);
      db.user.count.mockResolvedValue(0);

      const error = await service
        .createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto)
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).message).toContain('errors.event.invitee_friends_of_friends_only');
      expectNothingSent();
    });

    // The settings PATCH doesn't offer the extended network as a policy
    // (#497). Stored by a write that skips it, the policy lets nobody in, a
    // friend included.
    it('refuses every invite under an ExtendedNetwork event policy, which no route accepts but a direct write could store (#497)', async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        householdInviteePolicy: Reach.Public,
        eventInviteePolicy: Reach.ExtendedNetwork,
      } as never);
      db.friendship.findFirst.mockResolvedValue({ status: FriendshipStatus.Accepted } as never);

      const error = await service
        .createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto)
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).message).toContain('errors.event.invitee_friends_only');
      expectNothingSent();
    });

    it('asks nothing about the creator listed among the invitees, and invites them to nothing', async () => {
      await service.createEvent({ title: 'X', inviteUserIds: ['user-1'] } as CreateEventDto);

      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(invites.createWithin).not.toHaveBeenCalled();
    });
  });

  // An invitee has no attendee row and no event role until they accept
  // (#742): the create sends each of them an invite, as the invite route
  // would, in the create's own transaction.
  describe('the invites createEvent sends (#742)', () => {
    beforeEach(() => {
      unwrapTransaction(db);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'X', createdById: 'user-1' })));
      db.event.count.mockResolvedValue(1);
      abilityService.getActingUserId.mockReturnValue('user-1');
    });

    it("writes an invite per invitee in the create's transaction, and no attendee row", async () => {
      await service.createEvent({
        title: 'X',
        inviteUserIds: ['user-2', 'user-3', 'user-2', 'user-1'],
      } as CreateEventDto);

      // The host is the one attendee the create writes.
      const attendees = db.event.create.mock.calls[0][0].data.attendees?.create as object[];
      expect(attendees).toHaveLength(1);
      expect(attendees[0]).toEqual(expect.objectContaining({ user: { connect: { id: 'user-1' } } }));

      // One invite per person, from the creator, offering the participant
      // role, on the create's transaction client.
      expect(invites.createWithin.mock.calls.map(([, input]) => input)).toEqual([
        expect.objectContaining({
          type: 'Event',
          eventId: 'event-1',
          inviterId: 'user-1',
          inviteeId: 'user-2',
          inviteeName: 'user-2',
          roleId: 'role-EventParticipant',
          message: null,
        }),
        expect.objectContaining({ eventId: 'event-1', inviterId: 'user-1', inviteeId: 'user-3' }),
      ]);
      for (const [client] of invites.createWithin.mock.calls) {
        expect(client).toBe(db);
      }
    });

    // The household's share comes first, then the event's, as every invite
    // write takes it before the invite rows (`shareLiveEvent`).
    it('takes the new event row as a share after writing it, before the first invite', async () => {
      // One log across mocks from different factories, whose call counters
      // are not comparable.
      const steps: string[] = [];
      const created = withDates(makeEvent({ id: 'event-1', title: 'X', createdById: 'user-1' }));
      db.event.create.mockImplementation((() => {
        steps.push('event');

        return Promise.resolve(created);
      }) as never);
      db.$queryRaw.mockImplementation(((query: Prisma.Sql) => {
        if (/FROM events WHERE id = .* FOR SHARE$/.test(rawQueryText(query))) {
          steps.push(`share:${query.values.join()}`);
        }

        return Promise.resolve([]);
      }) as never);
      invites.createWithin.mockImplementation((_tx, { inviteeId }) => {
        steps.push(`invite:${inviteeId}`);

        return Promise.resolve(inviteCreationFor(String(inviteeId)));
      });

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(steps).toEqual(['event', 'share:event-1', 'invite:user-2']);
    });

    it('takes no share and writes no invite for a create with no invitees', async () => {
      await service.createEvent({ title: 'X' } as CreateEventDto);

      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(invites.createWithin).not.toHaveBeenCalled();
    });

    it('announces each invite after commit, and warns of the soft quotas they went past (#742)', async () => {
      const steps: string[] = [];
      // The answer's batch read (#1026) runs after the commit, so it records nothing.
      db.$transaction.mockImplementation((async (operations: unknown) => {
        if (Array.isArray(operations)) {
          return Promise.all(operations);
        }

        const result = await (operations as (tx: MockDatabaseService) => unknown)(db);
        steps.push('commit');
        return result;
      }) as never);
      invites.emit.mockImplementation(() => void steps.push('emit'));
      const overage = { eventName: 'quota.soft-overage' } as unknown as QuotaSoftOverageEvent;
      quotas.take.mockImplementation(async (resource) => (resource === 'event_invite_count' ? [overage] : []));

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3'] } as CreateEventDto);

      expect(invites.emit).toHaveBeenCalledTimes(1);
      expect(invites.emit.mock.calls[0][0].map(({ subjectId }) => subjectId)).toEqual([
        'expired-user-2',
        'invite-user-2',
        'expired-user-3',
        'invite-user-3',
      ]);
      expect(quotas.emitSoftOverages).toHaveBeenCalledWith([overage]);
      expect(steps).toEqual(['commit', 'emit']);
    });

    // Taken one by one, a create with more invitees than the whole limit would
    // be refused partway, with a time to try again that can never work (#1934).
    it('takes a place for every invitee at once, after the event row and before the first invite', async () => {
      const steps: string[] = [];
      const created = withDates(makeEvent({ id: 'event-1', title: 'X', createdById: 'user-1' }));
      db.event.create.mockImplementation((() => {
        steps.push('event');

        return Promise.resolve(created);
      }) as never);
      quotas.take.mockImplementation((_resource, amount) => {
        steps.push(`take:${amount}`);

        return Promise.resolve([]);
      });
      invites.createWithin.mockImplementation((_tx, { inviteeId }) => {
        steps.push(`invite:${inviteeId}`);

        return Promise.resolve(inviteCreationFor(String(inviteeId)));
      });

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3', 'user-2'] } as CreateEventDto);

      expect(steps).toEqual(['take:1', 'event', 'take:2', 'invite:user-2', 'invite:user-3']);
      expect(quotas.take).toHaveBeenCalledWith('event_invite_count', 2n, { userId: 'user-1' }, db);
    });

    // A 402 can say when to try again. Told that first, a creator whose invitee
    // can't be invited would wait for a place and then be refused (#1934).
    it.each([
      ['no person', NotFoundException, () => db.user.findUnique.mockResolvedValue(null)],
      [
        'someone the event policy keeps out',
        ForbiddenException,
        () => db.systemSetting.findUnique.mockResolvedValue({ eventInviteePolicy: Reach.Friends } as never),
      ],
    ])('refuses an invitee who is %s before it asks the quota or writes the event', async (_name, refusal, arrange) => {
      arrange();
      quotas.take.mockRejectedValue(new QuotaExceededException('event_invite_count', REFUSAL, 2n));

      await expect(
        service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3'] } as CreateEventDto),
      ).rejects.toThrow(refusal);
      expect(quotas.take).not.toHaveBeenCalled();
      expect(db.event.create).not.toHaveBeenCalled();
    });

    it('checks each invitee once (#1934)', async () => {
      await service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3'] } as CreateEventDto);

      expect(db.systemSetting.findUnique).toHaveBeenCalledTimes(2);
      expect(invites.createWithin).toHaveBeenCalledTimes(2);
    });

    it('refuses the whole create when the invites do not all fit in a hard quota (#742)', async () => {
      quotas.take.mockImplementation((resource) =>
        resource === 'event_invite_count'
          ? Promise.reject(new QuotaExceededException(resource, REFUSAL, 2n))
          : Promise.resolve([]),
      );

      await expect(
        service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3'] } as CreateEventDto),
      ).rejects.toThrow(QuotaExceededException);
      expect(invites.createWithin).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // Even taking none is refused for a creator past a lowered limit.
    it.each([
      ['no invitees', undefined],
      ['only the creator invited', ['user-1']],
    ])('asks the invite quota nothing for a create with %s (#1934)', async (_name, inviteUserIds) => {
      await expect(service.createEvent({ title: 'X', inviteUserIds } as CreateEventDto)).resolves.toBeDefined();
      expect(quotas.take).not.toHaveBeenCalledWith(
        'event_invite_count',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    // The invitees gain no role until they accept, so only the creator's
    // graph, cached by this very request before the host row existed, is
    // stale. Without the eviction they cannot manage the event they just
    // created until the cache expires.
    it('evicts only the creator', async () => {
      await service.createEvent({ title: 'X', inviteUserIds: ['user-2', 'user-3', 'user-1'] } as CreateEventDto);

      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1']);
    });
  });

  it('createEvent sends event.event.created.v1 with ids only, keyed on the event', async () => {
    unwrapTransaction(db);
    db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
    db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'X', householdId: 'hh-1' })));

    await service.createEvent({ title: 'X', householdId: 'hh-1' } as CreateEventDto);

    // An event is created once, so its id names the occurrence.
    expect(emitter.emit).toHaveBeenCalledWith(WebhookEventType.EventCreated, {
      subjectId: 'event-1',
      householdId: 'hh-1',
      occurrenceId: 'event-1',
      data: { eventId: 'event-1', householdId: 'hh-1' },
    });
  });

  it('createEvent emits an EventCreatedEvent with the created row snapshot', async () => {
    unwrapTransaction(db);
    db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', title: 'X', createdById: 'user-1' })));
    db.event.count.mockResolvedValue(1);
    abilityService.getActingUserId.mockReturnValue('user-1');

    await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

    const [name, emitted] = emitter.emit.mock.calls[0];
    expect(name).toBe(EventCreatedEvent.eventName);
    expect(emitted).toBeInstanceOf(EventCreatedEvent);
    expect(emitted.action).toBe('create');
    expect(emitted.subjectId).toBe('event-1');
    expect(emitted.before).toBeNull();
    expect(emitted.after).toEqual(expect.objectContaining({ id: 'event-1', title: 'X', createdById: 'user-1' }));
    expect(emitted.invitedUserIds).toEqual(['user-2']);
  });

  it("createEvent dates the host's own attendance at the event's creation (#1027)", async () => {
    unwrapTransaction(db);
    db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', createdById: 'user-1' })));
    abilityService.getActingUserId.mockReturnValue('user-1');

    await service.createEvent({ title: 'X' } as CreateEventDto);

    // The host has answered by creating it: they are Attending. Typed as one
    // row or a list; createEvent writes a list.
    const [host] = db.event.create.mock.calls[0][0].data.attendees?.create as object[];
    expect(host).toEqual(
      expect.objectContaining({ status: EventParticipationStatus.Attending, rsvpDate: expect.any(Date) }),
    );
  });

  describe('what createEvent writes', () => {
    const startDate = new Date('2026-11-01T18:00:00.000Z');
    const endDate = new Date('2026-11-01T22:00:00.000Z');

    beforeEach(() => {
      unwrapTransaction(db);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', createdById: MOCK_ACTING_USER_ID })));
    });

    /** What the `call`-th create wrote. */
    const written = (call = 0) => db.event.create.mock.calls[call][0].data;

    it('schedules a fixed event, confirming its one occurrence with a policy of its own', async () => {
      await service.createEvent({
        title: 'X',
        occurrences: [{ label: 'Night', startDate, endDate, location: 'Den' }],
      } as CreateEventDto);

      expect(written().occurrences).toEqual({
        create: [
          {
            label: 'Night',
            startDate,
            endDate,
            location: 'Den',
            sortOrder: 0,
            policy: { create: {} },
            status: OccurrenceStatus.Confirmed,
            confirmedAt: expect.any(Date),
          },
        ],
      });
    });

    // A poll's occurrences are the candidates its votes choose between, so
    // none is confirmed and none gets a policy until one is chosen.
    it('plans a poll, proposing each occurrence in the order given unless it names its own', async () => {
      await service.createEvent({
        title: 'X',
        schedulingMode: EventSchedulingMode.Poll,
        occurrences: [{ startDate, sortOrder: 5 }, { startDate: endDate }],
      } as CreateEventDto);

      expect(written()).toHaveProperty('occurrences.create', [
        expect.objectContaining({
          sortOrder: 5,
          policy: undefined,
          status: OccurrenceStatus.Proposed,
          confirmedAt: null,
        }),
        expect.objectContaining({
          sortOrder: 1,
          policy: undefined,
          status: OccurrenceStatus.Proposed,
          confirmedAt: null,
        }),
      ]);
    });

    it('writes no status: the event stores decisions, and the rest comes from its dates (#795)', async () => {
      await service.createEvent({ title: 'X', schedulingMode: EventSchedulingMode.Poll } as CreateEventDto);
      await service.createEvent({ title: 'X', occurrences: [{ startDate }] } as CreateEventDto);

      expect(written(0)).not.toHaveProperty('status');
      expect(written(1)).not.toHaveProperty('status');
    });

    it('writes no occurrences for an empty list', async () => {
      await service.createEvent({ title: 'X', occurrences: [] } as unknown as CreateEventDto);

      expect(written().occurrences).toBeUndefined();
    });

    // The same code as a switch to Fixed with more than one date in play, so a
    // client announces one rule one way (#966).
    it('refuses a fixed event with more than one occurrence before writing, with EVENT_FIXED_MODE_TOO_MANY_DATES', async () => {
      await expect(
        service.createEvent({ title: 'X', occurrences: [{ startDate }, { startDate: endDate }] } as CreateEventDto),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_FIXED_MODE_TOO_MANY_DATES', message: t('errors.event.fixed_mode_single') },
      });
      expect(db.event.create).not.toHaveBeenCalled();
    });

    // Create judges the policy as the policy edit does, before the
    // transaction, so a refusal writes nothing (#1274).
    it('refuses a vote policy the policy edit would refuse, and opens no transaction (#1274)', async () => {
      await expect(
        service.createEvent({
          title: 'X',
          policy: { voteThresholdType: VoteThresholdType.Supermajority, voteThresholdValue: 150 },
        } as CreateEventDto),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'EVENT_POLICY_INVALID',
          message: t('errors.event_policy.threshold_percent_too_high', { min: 51, max: 100 }),
        },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    // Post access left out is AllAttendees, the column's default, so read
    // access narrowed alone is refused, as the policy edit refuses it (#1544).
    it('refuses a create that leaves post access wider than read access, and opens no transaction (#1544)', async () => {
      await expect(
        service.createEvent({ title: 'X', policy: { chatReadAccess: EventChatAccess.Attending } } as CreateEventDto),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_POLICY_CHAT_POST_WIDER', message: t('errors.event_policy.chat_post_wider') },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('stores the event chat settings it was given (#1544)', async () => {
      const chat = {
        chatEnabled: false,
        chatReadAccess: EventChatAccess.Responded,
        chatPostAccess: EventChatAccess.Attending,
        chatSpectatorsMayPost: true,
      };

      await service.createEvent({ title: 'X', policy: chat } as CreateEventDto);
      await service.createEvent({ title: 'X', policy: { maxAttendees: 6 } } as CreateEventDto);

      expect(written(0)).toMatchObject({ policy: { create: chat } });

      // Left out, each takes its column's default.
      for (const field of Object.keys(chat)) {
        expect(written(1)).toHaveProperty(`policy.create.${field}`, undefined);
      }
    });

    it("stores who edits the event's plays as it was given (#2008)", async () => {
      await service.createEvent({ title: 'X', policy: { playEditing: PlayEditing.Locked } } as CreateEventDto);
      await service.createEvent({ title: 'X', policy: { maxAttendees: 6 } } as CreateEventDto);

      expect(written(0)).toMatchObject({ policy: { create: { playEditing: PlayEditing.Locked } } });
      // Left out, the column's default, Players.
      expect(written(1)).toHaveProperty('policy.create.playEditing', undefined);
    });

    it('creates an empty policy when the request names none', async () => {
      await service.createEvent({ title: 'X' } as CreateEventDto);

      expect(written().policy).toEqual({ create: {} });
    });

    // Left out, the scope is the column's default, Any (`event-policy.prisma`):
    // what a date's policy could do before there was a scope (#796).
    it('defaults the occurrence override scope to Any (#796)', async () => {
      await service.createEvent({ title: 'X', policy: { maxAttendees: 6 } } as CreateEventDto);
      await service.createEvent({
        title: 'X',
        policy: { occurrenceOverrideScope: OccurrenceOverrideScope.TightenOnly },
      } as CreateEventDto);

      expect(written(0)).toHaveProperty('policy.create.occurrenceOverrideScope', undefined);
      expect(written(1)).toHaveProperty('policy.create.occurrenceOverrideScope', OccurrenceOverrideScope.TightenOnly);
    });

    it('stores the allowed platform types and platforms it was given (#1268)', async () => {
      db.platform.count.mockResolvedValue(2 as never);

      await service.createEvent({
        title: 'X',
        policy: {
          allowedPlatformTypes: [PlatformType.Tabletop, PlatformType.PC],
          allowedPlatformIds: ['plat-1', 'plat-2'],
        },
      } as CreateEventDto);

      expect(db.platform.count).toHaveBeenCalledWith({ where: { id: { in: ['plat-1', 'plat-2'] } } });
      expect(written()).toMatchObject({
        policy: {
          create: {
            allowedPlatformTypes: { create: [{ platformType: 'Tabletop' }, { platformType: 'PC' }] },
            allowedPlatforms: {
              create: [{ platform: { connect: { id: 'plat-1' } } }, { platform: { connect: { id: 'plat-2' } } }],
            },
          },
        },
      });
    });

    it('serves the policy it created with its lists as ids (#1268)', async () => {
      const policy = makeEventPolicy('event-1');
      db.event.create.mockResolvedValue(makeEvent({ id: 'event-1', createdById: MOCK_ACTING_USER_ID }));
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);

      const created = await service.createEvent({ title: 'X' } as CreateEventDto);

      expect(created.policy).toEqual(asPolicyView(policy));
    });

    it('refuses a platform or category id that matches no row before writing (#1268)', async () => {
      db.category.count.mockResolvedValue(0 as never);

      await expect(
        service.createEvent({ title: 'X', policy: { allowedCategoryIds: ['nope'] } } as unknown as CreateEventDto),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'EVENT_POLICY_UNKNOWN_REFERENCE', message: t('errors.event_policy.unknown_category') },
      });
      expect(db.event.create).not.toHaveBeenCalled();
    });

    it("links the policy's allowed categories when it names some", async () => {
      db.category.count.mockResolvedValue(2 as never);

      await service.createEvent({
        title: 'X',
        policy: { restrictToGameCategories: true, allowedCategoryIds: ['cat-1', 'cat-2'] },
      } as CreateEventDto);

      expect(written()).toMatchObject({
        policy: {
          create: {
            restrictToGameCategories: true,
            allowedCategories: {
              create: [{ category: { connect: { id: 'cat-1' } } }, { category: { connect: { id: 'cat-2' } } }],
            },
          },
        },
      });
    });

    it('links no categories for an empty or absent list', async () => {
      await service.createEvent({ title: 'X', policy: { allowedCategoryIds: [] } } as unknown as CreateEventDto);
      await service.createEvent({ title: 'X', policy: { maxAttendees: 6 } } as CreateEventDto);

      expect(written(0)).not.toHaveProperty('policy.create.allowedCategories');
      expect(written(1)).not.toHaveProperty('policy.create.allowedCategories');
      expect(written(1)).toHaveProperty('policy.create.maxAttendees', 6);
    });
  });

  describe("createEvent's place in the event quota (#1932)", () => {
    beforeEach(() => {
      unwrapTransaction(db);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', createdById: 'user-1' })));
      db.event.count.mockResolvedValue(1);
      db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
      abilityService.getActingUserId.mockReturnValue('user-1');
    });

    it.each([
      ['a household event', 'hh-1', 'hh-1'],
      ['an event outside any household', null, undefined],
      ['an event with no household named', undefined, undefined],
    ])('takes a place for %s in the transaction', async (_name, householdId, counted) => {
      await service.createEvent({ title: 'X', householdId } as CreateEventDto);

      expect(quotas.take).toHaveBeenCalledWith('event_count', 1n, { userId: 'user-1', householdId: counted }, db);
    });

    // The household lock answers a dead household 404 first, and the insert is
    // the write the quota measures.
    it('takes the place after the household lock and before the insert', async () => {
      const steps: string[] = [];
      db.$queryRaw.mockImplementation((async () => {
        steps.push('lock');

        return [{ id: 'hh-1' }];
      }) as never);
      quotas.take.mockImplementation(async (resource) => {
        steps.push(`take:${resource}`);

        return [];
      });
      db.event.create.mockImplementation((() => {
        steps.push('insert');

        return Promise.resolve(withDates(makeEvent({ id: 'event-1', householdId: 'hh-1' })));
      }) as never);

      await service.createEvent({ title: 'X', householdId: 'hh-1' } as CreateEventDto);

      expect(steps).toEqual(['lock', 'take:event_count', 'insert']);
    });

    // Creates in one household wait for each other at its quota's lock, on
    // their own transactions' time.
    it("gives the transaction longer than Prisma's five seconds", async () => {
      await service.createEvent({ title: 'X', householdId: 'hh-1' } as CreateEventDto);

      expect(db.$transaction).toHaveBeenNthCalledWith(1, expect.any(Function), { timeout: 30_000 });
    });

    it('writes nothing and announces nothing when a hard quota refuses the event', async () => {
      quotas.take.mockRejectedValue(new QuotaExceededException('event_count', REFUSAL, 1n));

      await expect(service.createEvent({ title: 'X' } as CreateEventDto)).rejects.toThrow(QuotaExceededException);
      expect(db.event.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });

    it('warns of the soft quotas the event and its invites went past, after the commit', async () => {
      const event = { eventName: 'event' } as unknown as QuotaSoftOverageEvent;
      const invite = { eventName: 'invite' } as unknown as QuotaSoftOverageEvent;
      quotas.take.mockImplementation(async (resource) => (resource === 'event_count' ? [event] : [invite]));

      await service.createEvent({ title: 'X', inviteUserIds: ['user-2'] } as CreateEventDto);

      expect(quotas.emitSoftOverages).toHaveBeenCalledWith([event, invite]);
    });

    // A duplicate that took the last place refuses this create before its
    // insert, so no unique violation would ever send it to the lookup.
    it('replays the event a concurrent duplicate made when the quota refuses the create', async () => {
      db.event.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(makeEvent({ id: 'event-1' }));
      db.eventAttendee.findMany.mockResolvedValue([]);
      quotas.take.mockRejectedValue(new QuotaExceededException('event_count', REFUSAL, 1n));

      await expect(service.createEvent({ title: 'X', clientRequestId: 'k' } as CreateEventDto)).resolves.toMatchObject({
        id: 'event-1',
      });
      expect(db.event.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses a keyed create no duplicate made', async () => {
      db.event.findUnique.mockResolvedValue(null);
      quotas.take.mockRejectedValue(new QuotaExceededException('event_count', REFUSAL, 1n));

      await expect(service.createEvent({ title: 'X', clientRequestId: 'k' } as CreateEventDto)).rejects.toThrow(
        QuotaExceededException,
      );
    });
  });

  describe('the dates createEvent takes (#1935)', () => {
    const dates = (count: number) => Array.from({ length: count }, () => ({}));
    const create = (count: number, schedulingMode: EventSchedulingMode = EventSchedulingMode.MultiDay) =>
      service.createEvent({ title: 'X', schedulingMode, occurrences: dates(count) } as CreateEventDto);

    beforeEach(() => {
      unwrapTransaction(db);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-1', createdById: 'user-1' })));
      abilityService.getActingUserId.mockReturnValue('user-1');
    });

    it('takes 100', async () => {
      await create(100);

      expect(db.event.create).toHaveBeenCalled();
    });

    it('refuses 101 before its transaction, taking no place in a quota', async () => {
      await expect(create(101)).rejects.toMatchObject({ code: 'EVENT_DATE_LIMIT_REACHED' });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(quotas.take).not.toHaveBeenCalled();
      expect(db.event.create).not.toHaveBeenCalled();
    });

    it('refuses 101 with the limit for a Fixed event too, and 100 with its one date', async () => {
      await expect(create(101, EventSchedulingMode.Fixed)).rejects.toMatchObject({ code: 'EVENT_DATE_LIMIT_REACHED' });
      await expect(create(100, EventSchedulingMode.Fixed)).rejects.toMatchObject({
        code: 'EVENT_FIXED_MODE_TOO_MANY_DATES',
      });
    });

    it('answers a replay first', async () => {
      db.event.findUnique.mockResolvedValue(makeEvent({ id: 'event-1' }));
      db.eventAttendee.findMany.mockResolvedValue([]);

      await expect(
        service.createEvent({ title: 'X', clientRequestId: 'k', occurrences: dates(101) } as CreateEventDto),
      ).resolves.toMatchObject({ id: 'event-1' });
    });
  });

  describe('createEvent with a client request id (#252)', () => {
    // The event a first attempt made, as the replay lookup reads it.
    const original = makeEvent({ id: 'event-1', title: 'Original', createdById: 'user-1' });
    const occurrence = makeEventOccurrence({ id: 'occ-1', eventId: 'event-1' });
    const policy = makeEventPolicy('event-1');

    // Every attendee row on the event: its host, one invitee, and a guest, who
    // has no account and so no graph to evict.
    const attendeeRows = [{ userId: 'user-1' }, { userId: 'user-3' }, { userId: null }];

    // A retry whose payload differs from the original's, in a household that
    // has since been deleted: the replay must answer with the original anyway.
    const retry = {
      title: 'Different',
      householdId: 'hh-gone',
      inviteUserIds: ['user-9'],
      clientRequestId: 'k',
    } as CreateEventDto;

    /** The attendees the replay's scoped read returns; the eviction's unscoped read gets every row. */
    const attendeesReadAs = (scoped: unknown[]) =>
      db.eventAttendee.findMany.mockImplementation(((args: { select?: unknown }) =>
        Promise.resolve(args.select ? attendeeRows : scoped)) as never);

    beforeEach(() => {
      abilityService.getActingUserId.mockReturnValue('user-1');
      unwrapTransaction(db);
      db.eventOccurrence.findMany.mockResolvedValue([occurrence]);
      db.eventPolicy.findUnique.mockResolvedValue(withPolicyJoinRows(policy) as never);
      attendeesReadAs([]);
    });

    it('replays the event already under the key, before any check, lock or write', async () => {
      db.event.findUnique.mockResolvedValue(original);

      // Its one date, in 2024, has passed (#795). Nobody opened it (#1747).
      await expect(service.createEvent(retry)).resolves.toEqual({
        ...original,
        status: EventStatus.Completed,
        occurrences: [{ ...occurrence, liveState: 'NotOpen', endsAt: null }],
        attendees: [],
        policy: asPolicyView(policy),
      });
      expect(abilityService.assertCurrentActorCan).not.toHaveBeenCalled();
      // Only the replay's batch read: the create's interactive transaction never opens.
      expect(db.$transaction.mock.calls.every(([operations]) => Array.isArray(operations))).toBe(true);
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.event.create).not.toHaveBeenCalled();
    });

    // A cancel that commits between the key lookup and the parts must not
    // pair the lookup's uncancelled row with the cancel's dates, which would
    // read Planning: a status the event had neither before nor after (#795).
    it("answers with the row read again in the parts' snapshot, its status from the same snapshot's dates", async () => {
      const cancelled = { ...original, cancelledAt: new Date('2026-10-27T00:00:00Z') };
      db.event.findUnique.mockResolvedValueOnce(original).mockResolvedValueOnce(cancelled);

      await expect(service.createEvent(retry)).resolves.toEqual(
        expect.objectContaining({ cancelledAt: cancelled.cancelledAt, status: EventStatus.Cancelled }),
      );
      expect(db.event.findUnique).toHaveBeenLastCalledWith({ where: { id: 'event-1' } });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1' },
        select: EVENT_STATUS_DATE_SELECT,
      });
    });

    it('looks the key up under the creator, with no `deletedAt` filter and nothing embedded', async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent(retry);

      // No `deletedAt` filter: the row is the create's outcome even after a
      // soft delete, and the client reconciles against it. Nothing embedded:
      // an `include` would hand the creator every attendee whatever they may
      // read now.
      expect(db.event.findUnique).toHaveBeenCalledWith({
        where: { createdById_clientRequestId: { createdById: 'user-1', clientRequestId: 'k' } },
      });
    });

    // A creator who has lost read on the event since, or a removed attendee,
    // must not come back from a retry the way `GET /events/:id` would refuse.
    it("reads the replay's parts under their own ceilings, in the create's shape, without removed attendees", async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent(retry);

      expect(compose).toHaveBeenCalledWith(ResourceType.EventOccurrence, Action.read, { eventId: 'event-1' });
      expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: [COND] },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      expect(compose).toHaveBeenCalledWith(ResourceType.EventAttendee, Action.read, {
        eventId: 'event-1',
        removedAt: null,
      });
      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1', removedAt: null, AND: [COND] },
        include: EVENT_CREATE_ATTENDEE_INCLUDE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.EventPolicy, Action.read);
      expect(db.eventPolicy.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'event-1', AND: [COND] },
        include: POLICY_VIEW_INCLUDE,
      });
      expect(batchTransactionCall(db).options).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
    });

    // Eviction is idempotent, and it heals an original that committed but
    // crashed before its own eviction ran. Whose graph is stale does not
    // depend on whom the creator may see, so the scoped read, empty here,
    // does not decide it. The retry's invitees were never added.
    it("evicts every attendee row's user on a replay, read unscoped, not the retry's invitees", async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent(retry);

      expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
        where: { eventId: 'event-1' },
        select: { userId: true },
      });
      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-3']);
    });

    // The abilities primed at the request's start can predate the host role:
    // the loser of a concurrent create primed before the winner committed it,
    // and a retry after a crash before the original's eviction read the stale
    // graph. Outside a household that role is the creator's only read on the
    // parts, so they must be read under abilities resolved after the eviction.
    it('evicts, then primes the abilities again, before it reads the parts', async () => {
      // One log across mocks from different factories, whose call counters
      // are not comparable.
      const steps: string[] = [];
      db.event.findUnique.mockResolvedValue(original);
      permissions.invalidateUsers.mockImplementation(async () => void steps.push('evict'));
      abilityService.primeCurrentActor.mockImplementation(async () => void steps.push('prime'));
      abilityService.getCurrentResourceConditions.mockImplementation((type) => {
        steps.push(`ceiling:${type}`);

        return [COND];
      });

      await service.createEvent(retry);

      expect(steps).toEqual([
        'evict',
        'prime',
        `ceiling:${ResourceType.EventOccurrence}`,
        `ceiling:${ResourceType.EventAttendee}`,
        `ceiling:${ResourceType.EventPolicy}`,
      ]);
    });

    // The request's abilities predate the host role, so a fresh create builds
    // them again after evicting the creator, before it reads its answer
    // (#1026), as a replay does.
    it('evicts the creator and primes the abilities again after a fresh create, before reading its answer (#1026)', async () => {
      const steps: string[] = [];
      db.event.findUnique.mockResolvedValue(null);
      db.event.create.mockResolvedValue(makeEvent({ id: 'event-2', createdById: 'user-1' }));
      permissions.invalidateUsers.mockImplementation(async () => void steps.push('evict'));
      abilityService.primeCurrentActor.mockImplementation(async () => void steps.push('prime'));
      abilityService.getCurrentResourceConditions.mockImplementation((type) => {
        steps.push(`ceiling:${type}`);
        return [COND];
      });

      await service.createEvent({ title: 'X', clientRequestId: 'k' } as CreateEventDto);

      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['user-1']);
      expect(steps).toEqual([
        'evict',
        'prime',
        `ceiling:${ResourceType.EventOccurrence}`,
        `ceiling:${ResourceType.EventAttendee}`,
        `ceiling:${ResourceType.EventPolicy}`,
      ]);
    });

    // The answer is read after the create committed. Its emits go first, so a
    // failed read answers 500 with the notifications sent, and the retry's
    // replay, which emits nothing, has nothing left to make up for (#1026).
    it('emits a fresh create before reading its answer, so a failed read still notifies (#1026)', async () => {
      const steps: string[] = [];
      db.event.findUnique.mockResolvedValue(null);
      db.event.create.mockResolvedValue(makeEvent({ id: 'event-2', createdById: 'user-1' }));
      emitter.emit.mockImplementation((name) => {
        steps.push(`emit:${String(name)}`);

        return true;
      });
      invites.emit.mockImplementation(() => void steps.push('emit:invites'));
      quotas.emitSoftOverages.mockImplementation(() => void steps.push('emit:quotas'));
      abilityService.primeCurrentActor.mockImplementation(async () => void steps.push('prime'));
      db.$transaction.mockImplementation((async (operations: unknown) => {
        if (Array.isArray(operations)) {
          steps.push('read');

          throw new Error('read failed');
        }

        return (operations as (client: MockDatabaseService) => Promise<unknown>)(db);
      }) as never);

      await expect(service.createEvent({ title: 'X', clientRequestId: 'k' } as CreateEventDto)).rejects.toThrow(
        'read failed',
      );

      expect(steps).toEqual([
        `emit:${EventCreatedEvent.eventName}`,
        `emit:${WebhookEventType.EventCreated}`,
        'emit:invites',
        'emit:quotas',
        'prime',
        'read',
      ]);
    });

    it('emits neither the created event nor its webhook on a replay, so no invitee is notified twice', async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent(retry);

      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // The original sent its invites and announced them once it committed;
    // the retry's invitees were never invited (#742).
    it('a replay emits no invite events', async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent(retry);

      expect(invites.createWithin).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
    });

    it('logs a create, and not a replay, which made nothing', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      db.event.findUnique.mockResolvedValueOnce(original).mockResolvedValueOnce(null);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-2', title: 'Fresh', createdById: 'user-1' })));

      await service.createEvent(retry);
      expect(log).not.toHaveBeenCalled();

      await service.createEvent({ title: 'Fresh', clientRequestId: 'k2' } as CreateEventDto);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith('Event "Fresh" (event-2) created by user user-1');

      log.mockRestore();
    });

    it('replays the row a concurrent duplicate committed when its create trips the unique', async () => {
      db.event.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(original);
      db.$transaction.mockImplementation(((operations: unknown) =>
        Array.isArray(operations) ? Promise.all(operations) : Promise.reject(uniqueViolationWithoutMeta())) as never);

      await expect(
        service.createEvent({ title: 'Original', clientRequestId: 'k' } as CreateEventDto),
      ).resolves.toMatchObject({ id: 'event-1' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('stores the key on a fresh create, and emits each event once', async () => {
      db.event.findUnique.mockResolvedValue(null);
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-2', createdById: 'user-1' })));

      await service.createEvent({ title: 'X', clientRequestId: 'k' } as CreateEventDto);

      expect(db.event.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ clientRequestId: 'k' }) }),
      );
      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([
        EventCreatedEvent.eventName,
        WebhookEventType.EventCreated,
      ]);
    });

    // DTO validation never runs for an in-process caller, so the service
    // normalizes the key itself.
    it('reads a whitespace-only key as no key', async () => {
      db.event.create.mockResolvedValue(withDates(makeEvent({ id: 'event-2', createdById: 'user-1' })));

      await service.createEvent({ title: 'X', clientRequestId: '   ' } as CreateEventDto);

      // The answer reads the new row back by id (#1026); no lookup by key.
      expect(db.event.findUnique).not.toHaveBeenCalledWith({
        where: { createdById_clientRequestId: expect.anything() },
      });
      expect(db.event.create.mock.calls[0][0].data.clientRequestId).toBeUndefined();
    });

    it('trims a padded key, so it finds the event its unpadded twin made', async () => {
      db.event.findUnique.mockResolvedValue(original);

      await service.createEvent({ ...retry, clientRequestId: '  k  ' });

      expect(db.event.findUnique).toHaveBeenCalledWith({
        where: { createdById_clientRequestId: { createdById: 'user-1', clientRequestId: 'k' } },
      });
    });
  });
});
