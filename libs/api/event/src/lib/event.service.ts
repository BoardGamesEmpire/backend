import { changedKeys, pickSnapshot } from '@bge/actor-context';
import type { EventOccurrence } from '@bge/database';
import {
  Action,
  createOrReplay,
  DatabaseService,
  Event,
  EventParticipationStatus,
  EventSchedulingMode,
  EventStatus,
  isPrismaDependentRecordNotFoundError,
  liveEventWhere,
  normalizeClientRequestId,
  OccurrenceStatus,
  Prisma,
  ResourceType,
  showsProfileTo,
  SystemRole,
} from '@bge/database';
import { lockExistingHousehold } from '@bge/household';
import { CodedHttpException, t } from '@bge/i18n';
import type { InviteDomainEvent } from '@bge/invites';
import { InviteService } from '@bge/invites';
import { logFailure } from '@bge/logger';
import {
  AbilityService,
  PermissionsService,
  resolveActingUserIdOrNull,
  resolveScopeSubjectId,
  ScopeComposer,
} from '@bge/permissions';
import type { QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import type { DefaultPaginationQueryDto, PaginatedRows } from '@bge/shared';
import { webhookEnvelope, WebhookEventType } from '@bge/webhooks';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import assert from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import { assertInvitable } from './attendee/invitable';
import { browseEventScope } from './browse-event-scope';
import { assertCreatedChatPolicy } from './chat/chat-policy';
import { ChatStandingService } from './chat/read-position/chat-standing.service';
import { ATTENDEE_ORDER } from './constants/attendee-order.constant';
import { ATTENDEE_USER_AND_ROLE_INCLUDE } from './constants/attendee-user-and-role.constant';
import type { CreatedEvent } from './constants/event-create-include.constant';
import { EVENT_CREATE_ATTENDEE_INCLUDE } from './constants/event-create-include.constant';
import { NOT_REMOVED } from './constants/not-removed.constant';
import { OCCURRENCE_ORDER } from './constants/occurrence-order.constant';
import type { CreateEventDto } from './dto/create-event.dto';
import type { ListEventsQueryDto } from './dto/list-events.query.dto';
import type { UpdateEventDto } from './dto/update-event.dto';
import { EventCreatedEvent, EventDeletedEvent, EventUpdatedEvent } from './events/event.events';
import type { EventInviteCreation } from './invite/event-invite.service';
import { EventInviteService } from './invite/event-invite.service';
import { assertNotArchived } from './lifecycle/event-lifecycle.helpers';
import { EVENT_DATE_LIMIT } from './occurrence/constants';
import { countDatesInPlay } from './occurrence/dates-in-play.util';
import type { LiveFields } from './occurrence/live-state';
import { LIVE_CLOCK_SETTING_SELECT, readLiveClock, toLiveClock, withLiveState } from './occurrence/live-state';
import { eventDateLimitReached } from './occurrence/occurrence-refusals';
import { assertValidCreatedVotingPolicy } from './policy/effective-policy';
import {
  eventPolicyReadArgs,
  readEventPolicyView,
  serveOccurrencePolicies,
  toEventPolicyViewOrNull,
} from './policy/policy-ceiling';
import { assertPolicyReferencesExist, policyListsCreateData } from './policy/policy-lists';
import type { EventPolicyView, OccurrencePolicyView } from './policy/policy-view';
import { POLICY_VIEW_INCLUDE } from './policy/policy-view';
import type { EventAttendance, EventListRow, OwnAttendeeWhere, ReadChatStandings } from './utils/event-attendance.util';
import {
  EVENT_ATTENDANCE_SELECT,
  readEventAttendance,
  toEventAttendance,
  withEventAttendance,
} from './utils/event-attendance.util';
import type { EventWithStatus } from './utils/event-status.util';
import { EVENT_STATUS_DATE_SELECT, withEventStatus, withStatusAndLiveDates } from './utils/event-status.util';
import type { ListPartsWhere } from './utils/list-row-parts.util';
import { withListRowParts } from './utils/list-row-parts.util';
import { lockLiveEvent, shareLiveEvent } from './utils/lock-live-event.util';
import { rsvpDateFor } from './utils/rsvp-date.util';
import { pageUpcomingEvents } from './utils/upcoming-events.util';

/**
 * How long a create's transaction may stay open, the wait for the event
 * quota's lock included (#1932). A create holds a household's lock until it
 * commits, up to 50 invites later, and every other create in that household
 * waits its turn. Each invite is several queries, so on a slow database a few
 * creates at once can pass Prisma's default of five seconds, and one with room
 * in the quota would fail.
 */
const EVENT_CREATE_TRANSACTION_TIMEOUT_MS = 30_000;

@Injectable()
export class EventService {
  private readonly logger = new Logger(EventService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly permissions: PermissionsService,
    private readonly scopeComposer: ScopeComposer,
    private readonly invites: InviteService,
    private readonly eventInvites: EventInviteService,
    private readonly quotas: QuotaService,
    private readonly chatStandings: ChatStandingService,
  ) {}

  /**
   * One page of the events the caller is an attendee of, plus the total
   * matching count for the response envelope (#372).
   *
   * The scope is the endpoint's own: events with an attendee row for the
   * caller, hosts included, since creating an event makes its host an
   * attendee (#512, #365). The row counts whatever its RSVP status, so an
   * event the caller declined is listed too. An open invite is no row, so an
   * event the caller is only invited to is not listed until they accept
   * (#742). An RSVP changes only the row's status, not any event role
   * attached to it, so filtering on status
   * here would hide events the caller can still read and answer. A row a host
   * removed does not count: it keeps no role, so the event is no longer the
   * caller's to answer (#551). Before this the caller's ceiling WAS the scope, so
   * the one route returned a plain user their events, a household member every
   * event in their households, a friend their friends' `Friends`-visible events
   * and staff every event on the server. The ceiling is still ANDed in, as the
   * limit rather than the answer: for an `apiKey` actor it carries the
   * key ∩ owner floor. It limits which events are listed. Each row's dates and
   * policy are read apart, under their own types' ceilings, with the status
   * from every date (`withListRowParts`, #1026). An event the list no longer
   * shows stays readable by id for whoever could read it before. It is
   * narrowed out of the list, not withdrawn.
   *
   * `liveEventWhere` stays beside the scope. A soft delete keeps the attendee
   * rows, and a household delete stamps only the household, so the attendance
   * clause alone still matches a deleted event or a deleted household's (#992).
   * `archivedAt: null` joins it unless `includeArchived` asks otherwise: the
   * host put the event away, and it stays readable by id (#795).
   *
   * Each date carries its live state, and every row is worked out on one
   * clock, whose setting is read in the page's snapshot (#1747).
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "the events I attend" has no meaning without a user, and the refusal must
   * never soften into an empty page. PROVISIONAL — #395.
   *
   * Each row also carries the acting user's `attendance`, from a read of its
   * own under the attendee ceiling (#867). The list's scope says they have a row
   * on every event it lists, and every event role reads attendees, so a session
   * gets it through its role. An actor who can't read the row, such as a key with
   * no read on attendees, gets `null`.
   *
   * That attendance carries `chat`, the caller's own read position, unread
   * count and chat mute in the event chat, or `null` where they can't read it
   * (#1550, #1551).
   *
   * Rows, count, parts and attendance come from one REPEATABLE READ snapshot,
   * so an event created or soft-deleted between the statements cannot make
   * `total` describe a list the actor was not served, and a row's parts and
   * attendance describe that row. The transaction is interactive because the
   * parts and attendance reads need the page's ids.
   */
  async getEvents(query: ListEventsQueryDto): Promise<PaginatedRows<EventListRow>> {
    const now = new Date();
    const userId = resolveScopeSubjectId(this.abilityService);

    const where = this.scopeComposer.compose(ResourceType.Event, Action.read, {
      ...liveEventWhere(),
      ...(query.includeArchived ? {} : { archivedAt: null }),
      attendees: { some: { userId, ...NOT_REMOVED } },
    });

    return this.db.$transaction(
      async (tx) => {
        const events = await tx.event.findMany({
          where,
          skip: query.skip,
          take: query.pageSize,
          // `id` breaks ties on `createdAt` so page boundaries hold between requests.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });

        const total = await tx.event.count({ where });

        const attendance = await readEventAttendance(
          tx,
          events.map(({ id }) => id),
          this.ownAttendeeWhere(userId),
          this.readChatStandings,
        );

        const clock = await readLiveClock(tx, now);

        // Unpaged: every date of every event on the page, up to 100 an event
        // (#1935), which is still a larger read than the one
        // `GET /events/:eventId/occurrences` was paginated to avoid. Paging it
        // is #404's.
        const rows = await withListRowParts(tx, events, this.listPartsWhere(), clock);

        return { rows: withEventAttendance(rows, attendance), total };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * One page of a household's upcoming events, soonest first, plus the total
   * for the envelope (#506). The acting user needn't attend them: a member who
   * doesn't gets the event's row with `attendance` `null`.
   *
   * The set is the endpoint's own, and the ceiling only limits it, so someone
   * outside the household gets what is open to them, such as its Public events,
   * and staff get this household's events rather than every event on the server. An empty page is a 200 with no check
   * for hidden rows, which would tell a stranger the household has events.
   *
   * The scope names the household, and whether its events are live is
   * `pageUpcomingEvents`' to say, as on browse: its upcoming-events filter
   * holds `liveEventWhere`, household half included. `HouseholdLivenessGuard`
   * passes an actor who can't read `Household`, such as a key scoped to events,
   * and a household delete stamps only the household, so that filter is what
   * keeps the key from listing a deleted household's events (#992).
   *
   * Each row's dates and policy are read under their own types' ceilings, as
   * on `GET /events` (#1026): a key scoped to events gets neither.
   *
   * A household's events aren't first-person, so `resolveScopeSubjectId` doesn't
   * apply: an actor with no user gets the same list, with `attendance` `null`,
   * as on `users/:userId/game-collections` (#514).
   */
  async getHouseholdEvents(
    householdId: string,
    query: DefaultPaginationQueryDto,
  ): Promise<PaginatedRows<EventListRow>> {
    const where = this.scopeComposer.compose(ResourceType.Event, Action.read, { householdId });

    return pageUpcomingEvents(
      this.db,
      where,
      { skip: query.skip, take: query.pageSize },
      new Date(),
      this.ownAttendeeWhere(resolveActingUserIdOrNull(this.abilityService)),
      this.listPartsWhere(),
      this.readChatStandings,
    );
  }

  /**
   * One page of another user's upcoming events, soonest first, plus the total
   * for the envelope (#485), at `GET /users/:userId/events`.
   *
   * The set is the events `userId` created, not the ones they attend: an
   * attendee list is the host's to share (#560), and listing a user's
   * attendance would tell the actor where they go. The ceiling only limits
   * the set, so a friend gets the events open to friends, and a stranger, or
   * an id that names no one, gets an empty page with no check for hidden rows,
   * which would tell them the user exists. While the user's profile is closed
   * to the actor there are none at all; an event the actor reads by another
   * route stays there (#1909).
   *
   * Upcoming only, as on a household's list (#506): `pageUpcomingEvents` keeps
   * out past, cancelled, archived and deleted events, and events in a deleted
   * household (#992). Each row's `attendance` is the acting user's own, and
   * its dates and policy are read under their own ceilings (#1026).
   *
   * Not first-person, so `resolveScopeSubjectId` doesn't apply: an actor with
   * no user is answered too, with `attendance` `null`, and only a `Public`
   * profile is open to it.
   */
  async getUserEvents(userId: string, query: DefaultPaginationQueryDto): Promise<PaginatedRows<EventListRow>> {
    const viewerId = resolveActingUserIdOrNull(this.abilityService);
    const where = this.scopeComposer.compose(ResourceType.Event, Action.read, {
      createdById: userId,
      createdBy: { is: showsProfileTo(viewerId) },
    });

    return pageUpcomingEvents(
      this.db,
      where,
      { skip: query.skip, take: query.pageSize },
      new Date(),
      this.ownAttendeeWhere(viewerId),
      this.listPartsWhere(),
      this.readChatStandings,
    );
  }

  /** The caller's own standings in the chats of a list's events, on the page's transaction (#1550). */
  private readonly readChatStandings: ReadChatStandings = (tx, eventIds) => this.chatStandings.read(tx, eventIds);

  /**
   * The ceilings a list's rows take their dates and policy under, bound to the
   * page's events (#1026), as `GET /events/:id` reads each under its own.
   */
  private listPartsWhere(): ListPartsWhere {
    return {
      occurrences: (eventIds) =>
        this.scopeComposer.compose(ResourceType.EventOccurrence, Action.read, { eventId: { in: [...eventIds] } }),
      policies: (eventIds) =>
        this.scopeComposer.compose(ResourceType.EventPolicy, Action.read, { eventId: { in: [...eventIds] } }),
    };
  }

  /**
   * Builds the where for the acting user's own attendee rows on a set of events,
   * under the attendee read ceiling, or `null` for an actor with no user (#867).
   * `EventAttendee.userId` is nullable, so a where on `userId: null` would match
   * the rows of attendees with no account; the `null` builder makes such a where
   * impossible to build.
   */
  private ownAttendeeWhere(userId: string | null): OwnAttendeeWhere | null {
    if (userId === null) {
      return null;
    }

    return (eventIds) =>
      this.scopeComposer.compose(ResourceType.EventAttendee, Action.read, {
        userId,
        ...NOT_REMOVED,
        eventId: { in: [...eventIds] },
      });
  }

  /**
   * One page of the upcoming events the acting user can read and has no
   * attendee row on, soonest first, plus the total for the envelope (#962).
   *
   * The set is the endpoint's own, `browseEventScope`: the Public events, a
   * friend's, a friend of a friend's and the acting user's households'. It is
   * the same set for every role. The ceiling is ANDed in as the limit, never the
   * answer: taken as the answer, it would list elevated users every event on
   * the server, the widening #512 removed from `GET /events` (#365). For an
   * `apiKey` actor the ceiling carries the key ∩ owner floor, so a key lists
   * only what its own permissions read.
   *
   * `pageUpcomingEvents` adds "upcoming" to the composed clause, for the page
   * and the count alike, then orders and pages the events soonest first. Its
   * rows are `GET /events` rows, each reading Scheduled or Ongoing.
   *
   * Each row's `attendance` is always `null`, because the scope leaves out every
   * event the acting user has a row on, so a parser never has to tell a missing
   * field from a `null` one (#867). The read finds nothing today. It still takes
   * the shared path rather than a special case, at the cost of one indexed read
   * per page, so the field stays right if the scope ever changes.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "the events I could join" has no meaning without a user, and the refusal
   * must never soften into an empty page. PROVISIONAL — #395.
   */
  async browseEvents(query: DefaultPaginationQueryDto): Promise<PaginatedRows<EventListRow>> {
    const userId = resolveScopeSubjectId(this.abilityService);
    const where = this.scopeComposer.compose(ResourceType.Event, Action.read, browseEventScope(userId));

    return pageUpcomingEvents(
      this.db,
      where,
      { skip: query.skip, take: query.pageSize },
      new Date(),
      this.ownAttendeeWhere(userId),
      this.listPartsWhere(),
      this.readChatStandings,
    );
  }

  /**
   * The event, with its occurrences, attendees and policy.
   *
   * Each of the three is a read of its own, under its own type's ceiling
   * (#560). Embedded in the event read, they went to whoever could read the
   * event: a friend of the host, or a household guest, got every attendee,
   * with the email address of each guest who has no account. Clipping them
   * inside the `include` would fail open (#559), so each ceiling sits in its
   * own read's top-level `where`, bound to this event. A caller with no read
   * on one of them gets `[]` for it, or `null` for the policy. The dates' own
   * policies are read beside the event's, and are served only with it (#1211).
   *
   * The event's `status` is worked out from a sixth read, of every one of its
   * dates, with no ceiling (#795). The status is a fact about the event, so
   * whoever reads the event gets it, whatever their occurrence ceiling; a
   * staff member or friend whose ceiling clips the dates would otherwise see
   * a status the event doesn't have. Only the columns it needs are read, and
   * every occurrence read grant mirrors an event read grant today. A live
   * date makes the event Ongoing (#1747), so these columns say whether each
   * date is live too.
   *
   * A seventh read is the server's auto-end hours, so each served date's live
   * state and the event's status come from one clock (#1747).
   *
   * An eighth read is the acting user's own attendee row, under the attendee
   * ceiling (#867). It doesn't search `attendees`, which #404 may cap: a search
   * would then give some attendees `null`. `attendance` is `null` for an acting
   * user who doesn't attend or was removed, or an actor who can't read the row.
   * An actor with no user gets `null` with no read at all: this route admits
   * them, and `EventAttendee.userId` is nullable, so a where on `userId: null`
   * would match the row of an attendee with no account.
   *
   * The caller's standing in the event chat, `attendance.chat`, is read after
   * those, on the plain client, and only for a caller who has a row (#1550). So
   * the unread count can be a moment newer than the event it is served on, and
   * a 404, or a caller who doesn't attend, costs no extra read.
   *
   * The reads share one REPEATABLE READ snapshot, as the list's rows and count
   * do, so the parts describe the event at one moment. They run whether or not
   * the caller can read the event; if not, the 404 discards them. Each is an
   * indexed lookup by event, so a 404 costs a few small reads. Reading the
   * event first would cost every 200 an interactive transaction, or the shared
   * snapshot.
   *
   * Neither is paged, as the embed wasn't. An event has at most 100
   * occurrences (#1935); its attendees are unbounded, and limiting them is
   * #404's.
   */
  async getEventById(id: string): Promise<EventDetail> {
    const now = new Date();
    const ownAttendeeWhere = this.ownAttendeeWhere(resolveActingUserIdOrNull(this.abilityService));

    const [event, occurrences, attendees, policyRow, occurrencePolicyRows, statusDates, liveSetting, ownRows] =
      await this.db.$transaction(
        [
          this.db.event.findUnique({
            where: {
              id,
              ...liveEventWhere(),
              // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
              AND: this.abilityService.getCurrentResourceConditions(ResourceType.Event, Action.read),
            },
          }),

          this.db.eventOccurrence.findMany({
            where: this.scopeComposer.compose(ResourceType.EventOccurrence, Action.read, { eventId: id }),
            orderBy: OCCURRENCE_ORDER,
          }),

          this.db.eventAttendee.findMany({
            where: this.scopeComposer.compose(ResourceType.EventAttendee, Action.read, { eventId: id, ...NOT_REMOVED }),
            include: ATTENDEE_USER_AND_ROLE_INCLUDE,
            orderBy: ATTENDEE_ORDER,
          }),

          this.db.eventPolicy.findUnique(eventPolicyReadArgs(this.abilityService, id)),

          // The dates' own policies carry no ceiling of their own: the event's
          // policy read above is theirs, and they are dropped when it is hidden,
          // and for any date the caller isn't served. Read in the dates' order.
          this.db.eventOccurrencePolicy.findMany({
            where: { occurrence: { eventId: id } },
            include: POLICY_VIEW_INCLUDE,
            orderBy: OCCURRENCE_ORDER.map((order) => ({ occurrence: order })),
          }),

          this.db.eventOccurrence.findMany({ where: { eventId: id }, select: EVENT_STATUS_DATE_SELECT }),

          this.db.systemSetting.findFirst({ select: LIVE_CLOCK_SETTING_SELECT }),

          ...(ownAttendeeWhere
            ? [this.db.eventAttendee.findMany({ where: ownAttendeeWhere([id]), select: EVENT_ATTENDANCE_SELECT })]
            : []),
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );

    assert(event, new NotFoundException(t('errors.event.not_found', { id })));

    // `ownRows` is undefined when no read was made, and `@@unique([eventId, userId])`
    // leaves at most one row when one was.
    const ownRow = ownRows?.[0];
    const chat = ownRow ? ((await this.chatStandings.read(this.db, [id])).get(id) ?? null) : null;

    const servedOccurrenceIds = new Set(occurrences.map(({ id: occurrenceId }) => occurrenceId));
    const clock = toLiveClock(liveSetting, now);

    return {
      ...withEventStatus(event, statusDates, clock),
      occurrences: occurrences.map((date) => withLiveState(date, clock)),
      attendees,
      policy: toEventPolicyViewOrNull(policyRow),
      occurrencePolicies: serveOccurrencePolicies(
        occurrencePolicyRows.filter(({ occurrenceId }) => servedOccurrenceIds.has(occurrenceId)),
        policyRow !== null,
      ),
      attendance: ownRow ? toEventAttendance(ownRow, chat) : null,
    };
  }

  async createEvent(dto: CreateEventDto): Promise<CreatedEvent & { status: EventStatus }> {
    const initiatedAt = new Date();
    const userId = this.abilityService.getActingUserId();
    const {
      occurrences,
      policy,
      householdId = null,
      inviteUserIds = [],
      clientRequestId: rawClientRequestId,
      ...eventFields
    } = dto;
    const clientRequestId = normalizeClientRequestId(rawClientRequestId);
    const uniqueInviteIds = Array.from(new Set(inviteUserIds.filter((id) => id !== userId)));
    // What the create's invites announce once it commits (#742), and the soft
    // quotas the event and its invites went past (#1932). A replay sends
    // neither, so it leaves these empty.
    const sent: { events: InviteDomainEvent[]; softOverages: QuotaSoftOverageEvent[] } = {
      events: [],
      softOverages: [],
    };

    // A retried create finds the event its first attempt made before any
    // check below runs (#252). The checks judged the original; a household
    // deleted or an invitee who blocked the creator since must not turn the
    // retry of a create that succeeded into a 404 or a 403.
    //
    // Both paths hand back the bare row. Its answer is read after the emits
    // (#1026), so a failure there cannot cost a committed create its
    // notifications.
    const { row: committed, replayed } = await createOrReplay<Event>({
      clientRequestId,
      find: (key) => this.findReplayedEvent(userId, key),
      logger: this.logger,
      label: 'event create',
      // A concurrent duplicate can take a quota's last place, so this create is
      // refused before it ever reaches the unique index (#1932).
      mayHaveLostTo: (error) => error instanceof QuotaExceededException,
      create: async () => {
        // The route's type-level check passes every user, since `create:event`
        // exists for all of them. What decides it is the household the event
        // joins: `create:event` covers none, and each household's own grant
        // covers that household. `null` goes on the subject explicitly — the
        // matcher reads a missing field as `null`, so leaving it out would pass
        // any household as an event outside one. No role renders for a
        // soft-deleted or unknown household, so no household grant matches it.
        this.abilityService.assertCurrentActorCan(Action.create, ResourceType.Event, { householdId });

        // The DTO cuts a longer list to one past the limit (#1935). Asked before
        // the mode's own rule, so the answer is the same whatever the mode.
        if (occurrences && occurrences.length > EVENT_DATE_LIMIT) {
          throw eventDateLimitReached();
        }

        this.validateOccurrencesForMode(dto.schedulingMode ?? EventSchedulingMode.Fixed, occurrences);

        // Create judges the policy as the policy edit does (#1274, #1544). Its
        // dates start with empty policies, so only the event's own needs
        // judging.
        assertValidCreatedVotingPolicy(policy);
        assertCreatedChatPolicy(policy);

        const write = async (tx: Prisma.TransactionClient) => {
          // The check above cannot settle whether the household is still live.
          // It read a graph that may predate a soft-delete, since the graph is
          // cached and eviction is best-effort, and a delete can commit after the
          // graph was built. The site Owner's grant names no household at all.
          // The share lock answers a dead or unknown household with 404, and holds
          // a concurrent soft-delete off until this event is written.
          if (householdId !== null) {
            await lockExistingHousehold(tx, householdId);
          }

          // An unknown id answers 400 with its own code, where the nested
          // connect would fail inside Prisma (#1268).
          await assertPolicyReferencesExist(tx, {
            platformIds: policy?.allowedPlatformIds,
            categoryIds: policy?.allowedCategoryIds,
          });

          // The invite route's checks on each invitee, and one refused fails
          // the whole create, 404 or 403 (#546). Asked before a quota is: its
          // 402 can say when to try again, and a creator who waited until then
          // would only be refused for the invitee (#1934).
          await assertInvitable(tx, userId, uniqueInviteIds);

          // The event takes a place in its creator's event quota and, when it
          // joins one, in the household's (#1932). The lock it takes is held
          // until the event commits, so two creates can't share the last place.
          const eventOverages = await this.quotas.take(
            'event_count',
            1n,
            { userId, householdId: householdId ?? undefined },
            tx,
          );

          const row = await tx.event.create({
            data: {
              ...eventFields,
              clientRequestId,

              household: householdId !== null ? { connect: { id: householdId } } : undefined,

              createdBy: { connect: { id: userId } },

              occurrences:
                occurrences && occurrences.length > 0
                  ? {
                      create: occurrences.map((occ, idx) => ({
                        label: occ.label,
                        startDate: occ.startDate,
                        endDate: occ.endDate,
                        location: occ.location,
                        sortOrder: occ.sortOrder ?? idx,
                        policy: dto.schedulingMode === EventSchedulingMode.Poll ? undefined : { create: {} },
                        status:
                          dto.schedulingMode === EventSchedulingMode.Poll
                            ? OccurrenceStatus.Proposed
                            : OccurrenceStatus.Confirmed,
                        confirmedAt: dto.schedulingMode === EventSchedulingMode.Poll ? null : new Date(),
                      })),
                    }
                  : undefined,

              policy: {
                create: policy
                  ? {
                      allowMemberInvites: policy.allowMemberInvites,
                      allowGuestInvites: policy.allowGuestInvites,
                      maxAttendees: policy.maxAttendees,
                      requireHostApprovalToJoin: policy.requireHostApprovalToJoin,
                      allowSpectators: policy.allowSpectators,
                      maxTotalParticipants: policy.maxTotalParticipants,
                      strictCapacity: policy.strictCapacity,
                      gameAdditionMode: policy.gameAdditionMode,
                      restrictToAttendeePool: policy.restrictToAttendeePool,
                      restrictToGameCategories: policy.restrictToGameCategories,
                      fillerMaxPlayTime: policy.fillerMaxPlayTime,
                      voteThresholdType: policy.voteThresholdType,
                      voteThresholdValue: policy.voteThresholdValue,
                      voteQuorumType: policy.voteQuorumType,
                      voteQuorumValue: policy.voteQuorumValue,
                      voteEligibility: policy.voteEligibility,
                      interestedWeight: policy.interestedWeight,
                      votingWindowHours: policy.votingWindowHours,
                      // Left out, the column's default, Any (#796).
                      occurrenceOverrideScope: policy.occurrenceOverrideScope,
                      chatEnabled: policy.chatEnabled,
                      chatReadAccess: policy.chatReadAccess,
                      chatPostAccess: policy.chatPostAccess,
                      chatSpectatorsMayPost: policy.chatSpectatorsMayPost,
                      playEditing: policy.playEditing,
                      ...policyListsCreateData(policy),
                      // always create an event policy -- even an empty one
                    }
                  : {},
              },

              attendees: {
                create: [
                  // The creator joins as the event's host, who has answered by
                  // creating it, so the answer is dated (#1027)
                  {
                    user: { connect: { id: userId } },
                    status: EventParticipationStatus.Attending,
                    rsvpDate: rsvpDateFor(EventParticipationStatus.Attending, initiatedAt),
                    role: {
                      create: {
                        role: { connect: { name: SystemRole.EventHost } },
                      },
                    },
                  },
                ],
              },
            },
          });

          // Each invitee is sent an invite, not an attendee row: they hold
          // no role on the event until they accept (#742). The creator's
          // authority is the create's own grant: their ability, built before
          // this event existed, has no rule for it.
          //
          // The invites take their places in the creator's event invite quota
          // all at once, so a create with more invitees than it has room for
          // is refused whole, and the refusal says when all of them would fit
          // (#1934). A create with no invitees doesn't ask: taking none is
          // still refused for a creator already past a lowered limit.
          //
          // The event's share is taken after the household's, as every invite
          // write takes it before the invite rows (`shareLiveEvent`).
          let inviteOverages: readonly QuotaSoftOverageEvent[] = [];
          if (uniqueInviteIds.length > 0) {
            await shareLiveEvent(tx, row.id);
            inviteOverages = await this.quotas.take(
              'event_invite_count',
              BigInt(uniqueInviteIds.length),
              { userId },
              tx,
            );
          }

          const invited: EventInviteCreation[] = [];

          for (const inviteeId of uniqueInviteIds) {
            invited.push(
              await this.eventInvites.inviteWithin(tx, {
                eventId: row.id,
                inviterId: userId,
                userId: inviteeId,
                role: SystemRole.EventParticipant,
                cleared: true,
              }),
            );
          }

          return { row, invited, softOverages: [...eventOverages, ...inviteOverages] };
        };

        const created = await this.db.$transaction(write, { timeout: EVENT_CREATE_TRANSACTION_TIMEOUT_MS });

        sent.events = created.invited.flatMap(({ events }) => events);
        sent.softOverages = created.softOverages;

        // The creator's graph was cached by this request, before the host row
        // existed. Without the eviction they hold no role on the event until the
        // cache expires. The invitees gain none until they accept (#742), so
        // theirs stay as they are.
        //
        // The eviction is for the creator's own next requests, and for this
        // one: the answer is read under the abilities built again from the new
        // graph, as the replay's is (#1026). The webhook dispatcher reads each
        // subscriber's graph from the database, so it doesn't depend on this
        // running before the emits (#732).
        await this.permissions.invalidateUsers([userId]);

        return created.row;
      },
    });

    // A replay emits nothing (#252): the original emitted once it committed,
    // and a second round would notify its invitees, announce its invites
    // (#742) and fire its webhook twice. It has already evicted, in
    // `findReplayedEvent`.
    //
    // Known residual: an original that committed but crashed before its emits
    // leaves its invitees unnotified, and the replay does not make up for it.
    // Emitting here would notify twice in the far commoner case where the
    // original's emits ran, and nothing records which case this is.
    if (!replayed) {
      this.emitCreated(committed, uniqueInviteIds, initiatedAt, sent);
    }

    // Then the answer, for the create and the replay alike, under abilities
    // built again from the evicted graph (#1026). It comes after the emits:
    // the create has committed, so a failure here answers 500 with its
    // notifications already sent. A retry carrying the same client request id
    // replays it; one without an id creates the event again, until the id is
    // required on create.
    await this.abilityService.primeCurrentActor();

    return this.readCreatedEvent(committed);
  }

  /**
   * What a fresh create announces once it has committed: the created event
   * and its webhook, then its invites (#742) and the soft quotas the event and
   * its invites went past. Read from the committed row, so it doesn't wait on
   * the answer's read (#1026).
   */
  private emitCreated(
    event: Event,
    uniqueInviteIds: string[],
    initiatedAt: Date,
    sent: { events: InviteDomainEvent[]; softOverages: QuotaSoftOverageEvent[] },
  ): void {
    this.eventEmitter.emit(
      EventCreatedEvent.eventName,
      new EventCreatedEvent(
        {
          id: event.id,
          title: event.title,
          schedulingMode: event.schedulingMode,
          createdById: event.createdById,
          householdId: event.householdId,
        },
        uniqueInviteIds,
        initiatedAt,
      ),
    );

    this.eventEmitter.emit(
      WebhookEventType.EventCreated,
      webhookEnvelope({
        subjectId: event.id,
        householdId: event.householdId,
        // An event is created once, so its id names this occurrence.
        occurrenceId: event.id,
        data: eventWebhookIds(event),
      }),
    );

    // The invites, after the event they invite to: any expired rivals the
    // lib stamped, then each invite. Last, the soft quotas the create went past.
    this.invites.emit(sent.events);
    this.quotas.emitSoftOverages(sent.softOverages);

    // Here rather than in the controller, which cannot tell a replay from a
    // create: a retried create made nothing, and must not log that it did.
    this.logger.log(`Event "${event.title}" (${event.id}) created by user ${event.createdById}`);
  }

  /**
   * The event a keyed create made under `clientRequestId`, for its replay
   * (#252). `createEvent` reads its answer with `readCreatedEvent`, in the
   * shape the create returned it.
   *
   * The row comes back whatever has happened to it since, soft delete
   * included, its own or its household's (#992): it is the creator's own
   * create, and its outcome. A creator who still hosts the event gets what
   * the create answered; one who has lost read on it since gets the event and
   * only what they may still see of it.
   *
   * A row found here is always a replay, so this is also where the replay
   * evicts, before the parts are read.
   */
  private async findReplayedEvent(userId: string, clientRequestId: string): Promise<Event | null> {
    const event = await this.db.event.findUnique({
      where: { createdById_clientRequestId: { createdById: userId, clientRequestId } },
    });

    if (!event) {
      return null;
    }

    // A replay evicts, as the original did: eviction is idempotent, and it
    // heals an original that committed but crashed before its own eviction
    // ran. Nothing records which attendee rows the create made, so it evicts
    // every user with a row on the event now: the original's host, and anyone
    // who accepted, was added or was removed since, whose own accept, add or
    // removal evicted them already and costs one graph rebuild here. Invitees
    // hold no row until they accept, and a replay sends no invite again, not
    // even for the retry's own invitees (#742). Read unscoped, unlike the
    // parts below: whose graph is stale does not depend on whom the creator
    // may see.
    const rows = await this.db.eventAttendee.findMany({ where: { eventId: event.id }, select: { userId: true } });

    await this.permissions.invalidateUsers(
      Array.from(new Set([userId, ...rows.flatMap(({ userId: id }) => (id === null ? [] : [id]))])),
    );

    // `createEvent` then resolves this request's abilities again. They were
    // primed when it began, which for the loser of a concurrent create is
    // before the winner committed the host role, and after a crash before the
    // original's eviction they came from the stale graph. Outside a household
    // that role is the creator's only read on the parts, so the replay
    // answered with no attendees and no policy. Re-priming the current actor
    // keeps an API key's restriction: the key's scope is resolved again with
    // the user's graph.
    return event;
  }

  /**
   * A created event as `POST /events` answers it, for the create and its
   * replay alike (#252, #1026): the row, and its dates, attendees and policy,
   * each read under its own type's ceiling, as `getEventById` reads them
   * (#560). A removed attendee is left out. A key that may create events but
   * not read their parts gets `[]` and `null` for them.
   *
   * `createEvent` evicts the creator's graph and builds this request's
   * abilities again first, on both paths. They were built before the host
   * role existed, and outside a household that role is the creator's only
   * read on the parts.
   *
   * The row is read again with its parts and its status dates, in one
   * snapshot, as `getEventById` reads them (#795). The row `fallback` carries
   * was read first, so a cancel committed since would pair its
   * not-yet-cancelled row with the cancel's dates: a status the event had
   * neither before nor after. The auto-end hours join the snapshot too, as
   * there (#1747).
   */
  private async readCreatedEvent(fallback: Event): Promise<CreatedEvent & { status: EventStatus }> {
    const now = new Date();
    const [row, occurrences, attendees, policyRow, statusDates, liveSetting] = await this.db.$transaction(
      [
        this.db.event.findUnique({ where: { id: fallback.id } }),

        this.db.eventOccurrence.findMany({
          where: this.scopeComposer.compose(ResourceType.EventOccurrence, Action.read, { eventId: fallback.id }),
          orderBy: OCCURRENCE_ORDER,
        }),

        this.db.eventAttendee.findMany({
          where: this.scopeComposer.compose(ResourceType.EventAttendee, Action.read, {
            eventId: fallback.id,
            ...NOT_REMOVED,
          }),
          include: EVENT_CREATE_ATTENDEE_INCLUDE,
          orderBy: ATTENDEE_ORDER,
        }),

        this.db.eventPolicy.findUnique(eventPolicyReadArgs(this.abilityService, fallback.id)),

        this.db.eventOccurrence.findMany({ where: { eventId: fallback.id }, select: EVENT_STATUS_DATE_SELECT }),

        this.db.systemSetting.findFirst({ select: LIVE_CLOCK_SETTING_SELECT }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    // A delete through the API, the event's or its household's, only stamps
    // a row, so `row` is here. It is gone only if the household's row was
    // removed outright since, outside the API, and the foreign key cascaded
    // to the event; its dates went with it, and `fallback` still names the
    // create.
    const clock = toLiveClock(liveSetting, now);

    return withEventStatus(
      {
        ...(row ?? fallback),
        occurrences: occurrences.map((date) => withLiveState(date, clock)),
        attendees,
        policy: toEventPolicyViewOrNull(policyRow),
      },
      statusDates,
      clock,
    );
  }

  async updateEvent(id: string, dto: UpdateEventDto) {
    const initiatedAt = new Date();
    assert(Object.keys(dto).length > 0, new BadRequestException(t('common.at_least_one_field')));

    try {
      const { existing, updated, policy, clock } = await this.db.$transaction(async (tx) => {
        // The before-snapshot is the row read under the lock, so it is the
        // state the write replaces, even when another write to the event went
        // first (#731).
        const existing = await lockLiveEvent(tx, id);

        // The route's guard passes anyone holding the grant on any event. The
        // grant is checked against this row before the patch is judged, so a
        // caller it doesn't reach gets 403, never a 400 that tells them how
        // many dates the event has in play (#796). The write repeats it.
        const updateCeiling = this.patchCeiling(dto);
        const entitled = (await tx.event.count({ where: { id, AND: updateCeiling } })) > 0;
        assert(entitled, new ForbiddenException(t('common.forbidden.update')));

        // A cancelled event can still be edited: its host may be putting it
        // right before reopening it (#956).
        assertNotArchived(existing);

        // Fixed holds one date. The count is read under the same lock a new
        // date takes, so a date added beside this switch is counted or waits
        // for it (#796). Existing dates keep their status.
        if (
          dto.schedulingMode === EventSchedulingMode.Fixed &&
          existing.schedulingMode !== EventSchedulingMode.Fixed &&
          (await countDatesInPlay(tx, id)) > 1
        ) {
          throw new CodedHttpException(
            Http.BadRequest,
            'EVENT_FIXED_MODE_TOO_MANY_DATES',
            t('errors.event.fixed_mode_dates_in_play'),
          );
        }

        const updated = await tx.event.update({
          where: { id, ...liveEventWhere(), AND: updateCeiling },
          data: dto,
          include: { occurrences: { orderBy: OCCURRENCE_ORDER } },
        });

        // Read under the policy ceiling, as GET /events/:id does (#796). A
        // writer who may update the event but not read its policy gets a null.
        const policy = await readEventPolicyView(tx, this.abilityService, id);

        return { existing, updated, policy, clock: await readLiveClock(tx, initiatedAt) };
      });

      // The audit row records only the columns whose values changed, before
      // and after, and a patch that re-sends stored values changes none, so it
      // emits no event and no webhook (#728).
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Object.keys returns string[]; the dto is the update's data, so its keys are Event columns (#1321)
      const changed = changedKeys(existing, updated, Object.keys(dto) as (keyof Event)[]);
      if (changed.length > 0) {
        this.eventEmitter.emit(
          EventUpdatedEvent.eventName,
          new EventUpdatedEvent(pickSnapshot(existing, changed), pickSnapshot(updated, changed), initiatedAt),
        );

        // Their names, never their values: a receiver reads the values with
        // its own credentials. No occurrenceId, since nothing here names one
        // update stably (#127), so each emit is its own delivery.
        this.eventEmitter.emit(
          WebhookEventType.EventUpdated,
          webhookEnvelope({
            subjectId: updated.id,
            householdId: updated.householdId,
            data: { ...eventWebhookIds(updated), changedFields: changed },
          }),
        );
      }

      // The update read back every date, with no ceiling.
      return withStatusAndLiveDates({ ...updated, policy }, clock);
    } catch (error) {
      // A refusal the route is specified to produce: rethrown, not logged as a failure (#238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      if (isPrismaDependentRecordNotFoundError(error)) {
        this.logger.debug(`Updating event with ID ${id}: the scoped write matched no row`);
        throw new ForbiddenException(t('common.forbidden.update'));
      }

      logFailure(this.logger, `Error updating event with ID ${id}`, error);
      throw error;
    }
  }

  async deleteEvent(id: string): Promise<EventWithStatus> {
    const initiatedAt = new Date();
    const userId = this.abilityService.getActingUserId();
    try {
      // The transaction takes the event's row lock first, which every write to
      // its dates waits on (#795). So no date write commits between the delete
      // and the read of the dates that comes back with it, and a failed read
      // rolls the delete back rather than reporting a delete that happened as
      // one that didn't. A delete that loses a race to another finds the row
      // deleted under the lock and answers 404, as a request arriving after the
      // first delete would (#731).
      //
      // The event's outstanding invites are revoked in the same transaction,
      // after the event's lock, which is the lock order the invites lib sets:
      // the context row, then invites (#742). An invite create takes the row
      // FOR SHARE first, so none is inserted after the revoke on an event
      // being deleted, and an accept queued behind the delete finds it gone.
      const {
        deleted: { occurrences: dates, ...event },
        revoked,
        clock,
      } = await this.db.$transaction(async (tx) => {
        await lockLiveEvent(tx, id);

        const deleted = await tx.event.update({
          where: {
            id,
            ...liveEventWhere(),
            // eslint-disable-next-line no-restricted-syntax -- single-row soft delete by id, not a collection read
            AND: this.abilityService.getCurrentResourceConditions(ResourceType.Event, Action.delete),
          },
          data: {
            deletedAt: new Date(),
            deletedById: userId,
          },
          include: { occurrences: { select: EVENT_STATUS_DATE_SELECT } },
        });

        return {
          deleted,
          revoked: await this.invites.revokeOutstandingWithin(tx, { eventId: id }),
          clock: await readLiveClock(tx, initiatedAt),
        };
      });

      // Each invitee hears their invite was revoked only once the delete has
      // committed (#742).
      this.invites.emit(revoked.events);

      this.eventEmitter.emit(
        EventDeletedEvent.eventName,
        new EventDeletedEvent(
          { id: event.id, title: event.title, createdById: event.createdById, householdId: event.householdId },
          userId,
          initiatedAt,
        ),
      );

      // Emitted after the delete commits, so the descriptor marks the subject
      // deleted and dispatch reads the deleted row. Nothing restores an event,
      // so its id names this occurrence.
      this.eventEmitter.emit(
        WebhookEventType.EventDeleted,
        webhookEnvelope({
          subjectId: event.id,
          householdId: event.householdId,
          occurrenceId: event.id,
          data: eventWebhookIds(event),
        }),
      );

      return withEventStatus(event, dates, clock);
    } catch (error) {
      // A refusal the route is specified to produce: rethrown, not logged as a failure (#238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      if (isPrismaDependentRecordNotFoundError(error)) {
        this.logger.debug(`Deleting event with ID ${id}: the scoped write matched no row`);
        throw new ForbiddenException(t('common.forbidden.delete'));
      }

      logFailure(this.logger, `Error deleting event with ID ${id}`, error);
      throw error;
    }
  }

  /**
   * The write ceiling of a PATCH: each column the patch sends adds the
   * conditions of the permissions that cover it, so the event must fall under
   * every one. Read with no field, the ceiling took every update permission on
   * Event, so an API key scoped to only the cancel or archive permission,
   * whose fields leave these columns out, could edit the event (#1295). A
   * column no permission covers yields the deny-all, so the caller gets 403.
   * The keys are never empty, since {@link updateEvent} refuses an empty patch
   * first.
   *
   * The catalog binds every column to the same permissions, so the columns
   * mostly yield the same clauses. Each is kept once: repeating a clause in an
   * AND changes nothing but the size of the WHERE.
   */
  private patchCeiling(dto: UpdateEventDto): Prisma.EventWhereInput[] {
    const clauses = Object.keys(dto).flatMap((field) =>
      // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
      this.abilityService.getCurrentResourceConditions(ResourceType.Event, Action.update, field),
    );

    return clauses.filter((clause, index) => clauses.findIndex((kept) => isDeepStrictEqual(kept, clause)) === index);
  }

  private validateOccurrencesForMode(mode: EventSchedulingMode, occurrences?: CreateEventDto['occurrences']): void {
    // The same rule, and code, as a switch to Fixed with more than one live
    // date, worded for a create (#966).
    if (mode === EventSchedulingMode.Fixed && occurrences && occurrences.length > 1) {
      throw new CodedHttpException(
        Http.BadRequest,
        'EVENT_FIXED_MODE_TOO_MANY_DATES',
        t('errors.event.fixed_mode_single'),
      );
    }
  }
}

/**
 * What every Event webhook carries: ids only. `data` is copied verbatim to a
 * URL the subscriber controls, and an event's title, description and
 * `location` (which may be a home address) are not the subscriber's to
 * forward. A receiver that wants them reads the event with its own
 * credentials and gets what that read allows.
 */
export function eventWebhookIds(event: Pick<Event, 'id' | 'householdId'>): {
  eventId: string;
  householdId: string | null;
} {
  return { eventId: event.id, householdId: event.householdId };
}

/**
 * `GET /events/:id`. The shape is the one the event read embedded before
 * #560, so the route's response is unchanged; only who gets each part is.
 * Each date carries its live state, worked out on read (#1747).
 */
export type EventDetail = Prisma.EventGetPayload<{
  include: {
    attendees: { include: typeof ATTENDEE_USER_AND_ROLE_INCLUDE };
  };
}> & {
  attendance: EventAttendance | null;

  /**
   * Each served date that has a policy row, under the event policy's ceiling; a date without one inherits
   * everything. `[]` when `policy` is `null` (#1211).
   */
  occurrencePolicies: OccurrencePolicyView[];

  occurrences: (EventOccurrence & LiveFields)[];
  policy: EventPolicyView | null;
  status: EventStatus;
};
