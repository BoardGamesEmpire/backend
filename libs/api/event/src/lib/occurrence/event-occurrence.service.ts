import { changedKeys, pickSnapshot } from '@bge/actor-context';
import {
  Action,
  AvailabilityResponse,
  DatabaseService,
  EventAvailabilityVote,
  EventOccurrence,
  EventParticipationStatus,
  EventSchedulingMode,
  liveEventWhere,
  OccurrenceStatus,
  Prisma,
  ResourceType,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { LineupRemovalReason } from '@bge/notifications-service';
import { AbilityService, resolveActingUserIdOrNull, ScopeComposer } from '@bge/permissions';
import type { PaginatedRows, PaginationQueryDto } from '@bge/shared';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import assert from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import {
  emitGamesNobodyBrings,
  emitRemovedGames,
  LINEUP_GAME_SNAPSHOT_SELECT,
  lineupStillAhead,
  writeEventDates,
} from '../attendee/attendance';
import { NOT_REMOVED } from '../constants/not-removed.constant';
import { OCCURRENCE_ORDER } from '../constants/occurrence-order.constant';
import { assertEventExists, resolveActingAttendeeId } from '../event-access.helpers';
import { assertEventTakesPlanning } from '../lifecycle/event-lifecycle.helpers';
import { canReadEventPolicy, eventPolicyReadArgs, serveOccurrencePolicy } from '../policy/policy-ceiling';
import { POLICY_VIEW_INCLUDE } from '../policy/policy-view';
import type { DateWindow } from '../utils/date-end.util';
import { hasDatePassed } from '../utils/date-end.util';
import { EVENT_STATUS_DATE_SELECT } from '../utils/event-status.util';
import { lockLiveEventDates, shareLiveEvent } from '../utils/lock-live-event.util';
import { AVAILABILITY_VOTE_SLUG, countsAsVoter, voterGrantSelect } from '../vote/vote-grant';
import { OccurrenceEvents } from './constants';
import { OCCURRENCE_EDIT_FIELDS } from './constants/occurrence-edit-fields.constant';
import { assertDateRoom } from './date-limit';
import { readDateWithinCeiling, rethrowDateWriteFailure } from './date-write';
import { countDatesInPlay } from './dates-in-play.util';
import { AddOccurrenceDto } from './dto/add-occurrence.dto';
import { SubmitAvailabilityDto } from './dto/submit-availability.dto';
import { UpdateEventOccurrenceDto } from './dto/update-event-occurrence.dto';
import {
  AvailabilityVoteSubmittedEvent,
  OccurrenceAddedEvent,
  OccurrenceRemovedEvent,
  OccurrenceStatusChangedEvent,
  OccurrenceUpdatedEvent,
} from './events/occurrence.events';
import type { AvailabilitySummary, AvailabilitySummaryEntry } from './interfaces';
import { deriveLiveState, LIVE_CLOCK_SETTING_SELECT, readLiveClock, toLiveClock, withLiveState } from './live-state';
import { assertDateNotEnded } from './live/assert-date-not-ended';
import type { OccurrenceDetail } from './occurrence-detail';
import { toOccurrenceDetail } from './occurrence-detail';
import { occurrenceNotProposed, occurrenceTransitionRefused } from './occurrence-refusals';
import { groupByOccurrence, withVotesAndGames } from './votes-and-games';

@Injectable()
export class EventOccurrenceService {
  private readonly logger = new Logger(EventOccurrenceService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * One page of an event's occurrences plus the total for the response envelope.
   *
   * This read was unpaginated until #372 — it returned every occurrence of the
   * event, however many that was. A nested list is a tempting exception ("an
   * event has a handful of dates"), but nothing in the schema bounds it, and an
   * unbounded list read is the #11 self-DoS with a smaller number in front of
   * it. #372 paginates it; the response is a truncating change, which
   * pre-alpha allows without a shim.
   *
   * `id` breaks ties on `sortOrder`, which is an `Int @default(0)` and so shares
   * a value across every occurrence nobody has reordered. Without the
   * tie-breaker those rows drift across page boundaries between requests — page
   * 2 repeating a date page 1 already showed, and dropping another.
   *
   * The existence probe runs ahead of the read, so an event that does not exist
   * is a 404 rather than an empty page. It is deliberately NOT inside the
   * transaction below: pulling it in would mean an interactive transaction, and
   * holding a pooled connection and an open snapshot across the probe to spare
   * a check-then-act window is the wrong trade for a read. The window is real
   * and bounded — a soft delete keeps the occurrence rows, so an event deleted
   * between the probe and the read answers 200 with them rather than 404 — and
   * it is the ordinary TOCTOU any probe-then-read has. It says nothing about the
   * rows and count, which do share one snapshot.
   *
   * The scope is the path's event, composed with the caller's ceiling (#512).
   * Each occurrence's votes and games come from reads of their own, after the
   * page: see {@link withVotesAndGames}.
   *
   * Each row's live state is worked out on one clock, whose setting is read in
   * the page's snapshot (#1747).
   */
  async getOccurrences(eventId: string, pagination: PaginationQueryDto): Promise<PaginatedRows<OccurrenceDetail>> {
    const now = new Date();
    await assertEventExists(this.db, eventId);

    const where = this.scopeComposer.compose(ResourceType.EventOccurrence, Action.read, { eventId });

    // The policy's ceiling is read in the same snapshot as the page it gates.
    const [occurrences, total, policiesReadable, liveSetting] = await this.db.$transaction(
      [
        this.db.eventOccurrence.findMany({
          where,
          include: { policy: { include: POLICY_VIEW_INCLUDE } },
          orderBy: OCCURRENCE_ORDER,
          skip: pagination.skip,
          take: pagination.pageSize,
        }),

        this.db.eventOccurrence.count({ where }),

        this.db.eventPolicy.count({ where: eventPolicyReadArgs(this.abilityService, eventId).where }),

        this.db.systemSetting.findFirst({ select: LIVE_CLOCK_SETTING_SELECT }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const canReadPolicy = policiesReadable > 0;
    const clock = toLiveClock(liveSetting, now);

    return {
      rows: await withVotesAndGames(
        this.db,
        this.scopeComposer,
        occurrences.map((occurrence) => ({
          ...withLiveState(occurrence, clock),
          policy: serveOccurrencePolicy(occurrence.policy, canReadPolicy),
        })),
      ),
      total,
    };
  }

  async getOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    const now = new Date();
    await assertEventExists(this.db, eventId);

    // The policy's ceiling is read in the same snapshot as the date it gates,
    // as the page's is, and so is the setting its live state is worked out
    // with (#1747).
    const [occurrence, policiesReadable, liveSetting] = await this.db.$transaction(
      [
        this.db.eventOccurrence.findUnique({
          where: {
            id: occurrenceId,
            eventId,
            // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
            AND: this.abilityService.getCurrentResourceConditions(ResourceType.EventOccurrence, Action.read),
          },
          include: { policy: { include: POLICY_VIEW_INCLUDE } },
        }),

        this.db.eventPolicy.count({ where: eventPolicyReadArgs(this.abilityService, eventId).where }),

        this.db.systemSetting.findFirst({ select: LIVE_CLOCK_SETTING_SELECT }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    assert(occurrence, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

    const [detail] = await withVotesAndGames(this.db, this.scopeComposer, [
      {
        ...withLiveState(occurrence, toLiveClock(liveSetting, now)),
        policy: serveOccurrencePolicy(occurrence.policy, policiesReadable > 0),
      },
    ]);
    return detail;
  }

  async addOccurrence(eventId: string, dto: AddOccurrenceDto): Promise<OccurrenceDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    const event = await this.db.event.findUnique({
      where: { id: eventId, ...liveEventWhere() },
      select: { id: true, householdId: true },
    });

    assert(event, new NotFoundException(t('errors.event.not_found', { id: eventId })));

    // The route's policy check judges a create by type alone; bind it to the
    // row about to be written — the event in the path, and that event's
    // household for the household-bound grants.
    this.abilityService.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, {
      eventId,
      event: { householdId: event.householdId },
    });

    const {
      written: { occurrence, clock },
      removedGames,
    } = await this.db.$transaction((tx) =>
      writeEventDates(tx, eventId, initiatedAt, async () => {
        // A cancelled or archived event takes no new date (#795, #956). Read
        // under the date write's lock, which a cancel and an archive also take.
        await assertEventTakesPlanning(tx, eventId);

        // Before the Fixed rule: its refusal says to cancel the date the event
        // has and add the new one, and at the limit that add is refused too
        // (#1935).
        await assertDateRoom(tx, eventId);

        // The mode read before the lock is only good for the 404 and the
        // permission check. A PATCH that switches the event to Fixed holds
        // the same lock, so the mode is read again here, or a date could be
        // added to an event that just became Fixed with one date already (#796).
        // The lock has already refused an event that isn't live (#1065).
        const locked = await tx.event.findUniqueOrThrow({
          where: { id: eventId },
          select: { schedulingMode: true },
        });

        if (locked.schedulingMode === EventSchedulingMode.Fixed) {
          // A cancelled or declined date no longer holds the event's one
          // date, so it can be given a new one (#966).
          if ((await countDatesInPlay(tx, eventId)) >= 1) {
            throw new CodedHttpException(
              Http.BadRequest,
              'OCCURRENCE_FIXED_MODE_HAS_DATE',
              t('errors.occurrence.fixed_mode_single'),
            );
          }
        }

        const status =
          dto.status ??
          (locked.schedulingMode === EventSchedulingMode.Poll ? OccurrenceStatus.Proposed : OccurrenceStatus.Confirmed);

        const created = await tx.eventOccurrence.create({
          data: {
            event: { connect: { id: eventId } },
            label: dto.label,
            startDate: dto.startDate,
            endDate: dto.endDate,
            location: dto.location,
            status,
            sortOrder: dto.sortOrder ?? 0,
          },
        });

        return { occurrence: created, clock: await readLiveClock(tx, initiatedAt) };
      }),
    );

    this.eventEmitter.emit(
      OccurrenceAddedEvent.eventName,
      new OccurrenceAddedEvent(
        {
          id: occurrence.id,
          eventId: occurrence.eventId,
          label: occurrence.label,
          startDate: occurrence.startDate,
          endDate: occurrence.endDate,
          location: occurrence.location,
          status: occurrence.status,
          sortOrder: occurrence.sortOrder,
        },
        initiatedAt,
      ),
    );
    emitGamesNobodyBrings(this.eventEmitter, eventId, removedGames, actingUserId, initiatedAt);

    // A new occurrence has no votes or games yet, so it answers with none
    // rather than reading for them. That read would run after the row has
    // committed, and if it failed, a create that happened would be reported
    // as one that didn't, inviting a retry that adds the occurrence twice.
    //
    // It has no policy row either, so the policy is `null` without a ceiling
    // read (#1211). Nobody has opened it, but its live state is worked out
    // like any other date's, so the answer can't drift from a read (#1747).
    return { ...withLiveState(occurrence, clock), policy: null, availabilityVotes: [], games: [] };
  }

  async updateOccurrence(
    eventId: string,
    occurrenceId: string,
    dto: UpdateEventOccurrenceDto,
  ): Promise<OccurrenceDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    assert(Object.keys(dto).length > 0, new BadRequestException(t('common.at_least_one_field')));

    // Only the id: this read answers 404 and names the date whose votes and
    // games are read next. What the write replaces is read under the lock.
    const found = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true },
    });

    assert(found, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

    // Read before the write, so a failed read leaves the occurrence as it was.
    // The write can take games off the lineup, and the answer leaves those out.
    const [{ availabilityVotes, games }] = await withVotesAndGames(this.db, this.scopeComposer, [found]);

    try {
      const {
        written: { existing, updated, canReadPolicy, clock },
        removedGames,
      } = await this.db.$transaction((tx) =>
        writeEventDates(tx, eventId, initiatedAt, async () => {
          // Read again under the event's lock, which a removal also holds. An
          // edit that lost a race to the date's removal answers 404, as one
          // arriving second would. A removal can't be undone, so a failed
          // update after this read is the grant refusing the edit (#1064).
          // The whole row, since it is the state the write replaces, and the
          // audit is judged against it, even when another write to the date
          // went first (#728).
          const existing = await tx.eventOccurrence.findUnique({
            where: { id: occurrenceId, eventId },
          });
          assert(existing, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

          // Under the lock, so the answer and the policy it serves come from
          // the same state: an event made private meanwhile is read as it now
          // is (#1211).
          const canReadPolicy = await canReadEventPolicy(tx, this.abilityService, eventId);
          const clock = await readLiveClock(tx, initiatedAt);

          // The grant is checked before any state, so a caller who may not
          // edit the date learns nothing of it or its event: 403, never 400
          // (#1747, #956).
          const ceiling = this.editCeiling(dto);
          await readDateWithinCeiling(tx, { eventId, occurrenceId }, ceiling, { id: true }, 'common.forbidden.update');
          await assertEventTakesPlanning(tx, eventId);

          // A new start or end would move when an ended date ends on its own,
          // and could make it live again with no reopening on the record, so
          // an ended date refuses it: a host reopens it first (#1747). The
          // event answers before this, since an archived one wouldn't let the
          // host reopen the date (#956).
          if (movesSchedule(existing, dto)) {
            assertDateNotEnded(existing, clock);
          }

          const updated = await tx.eventOccurrence.update({
            where: {
              id: occurrenceId,
              AND: ceiling,
            },
            data: {
              label: dto.label,
              startDate: dto.startDate,
              endDate: dto.endDate,
              location: dto.location,
              sortOrder: dto.sortOrder,
            },
            include: { policy: { include: POLICY_VIEW_INCLUDE } },
          });

          // A new start or end moves a live date's scheduled end, so its
          // live state is worked out from the row as written (#1747).
          return { existing, updated, canReadPolicy, clock };
        }),
      );

      // Only the columns whose values changed are audited; a patch that
      // re-sends stored values emits nothing (#728).
      const changed = changedKeys(existing, updated, OCCURRENCE_EDIT_FIELDS);
      if (changed.length > 0) {
        this.eventEmitter.emit(
          OccurrenceUpdatedEvent.eventName,
          new OccurrenceUpdatedEvent(pickSnapshot(existing, changed), pickSnapshot(updated, changed), initiatedAt),
        );
      }

      emitGamesNobodyBrings(this.eventEmitter, eventId, removedGames, actingUserId, initiatedAt);

      const removedIds = new Set(removedGames.map((game) => game.id));
      return toOccurrenceDetail(
        updated,
        { availabilityVotes, canReadPolicy, games: games.filter((game) => !removedIds.has(game.id)) },
        clock,
      );
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Updating occurrence ${occurrenceId} for event ${eventId}`,
        'common.forbidden.update',
      );
    }
  }

  async removeOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    this.logger.debug(`Attempting to remove occurrence ${occurrenceId} from event ${eventId}`);

    const existing = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true },
    });

    assert(existing, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

    // The votes and games are deleted with the date, so they are read first,
    // only to answer with what was removed. One added between this read and
    // the delete is removed without being listed. Closing that gap would take
    // a lock on the date's row, held in an interactive transaction across both
    // reads and the delete, and this answer is all it would protect: the
    // domain events below come from reads under the event's lock (#677).
    const [{ availabilityVotes, games }] = await withVotesAndGames(this.db, this.scopeComposer, [existing]);

    try {
      const {
        written: { removed, canReadPolicy, clock, gamesWithDate, wereAhead },
        removedGames,
      } = await this.db.$transaction((tx) =>
        writeEventDates(tx, eventId, initiatedAt, async () => {
          // eslint-disable-next-line no-restricted-syntax -- single-row delete by id, not a collection read
          const deleteConditions = this.abilityService.getCurrentResourceConditions(
            ResourceType.EventOccurrence,
            Action.delete,
          );

          // Read under the event's lock, which a confirm or another removal
          // also holds, so the status is the one the delete meets. A Confirmed
          // date must be cancelled first, and is refused here, so its attendees
          // are told it is off before it disappears (#677). A removal that lost
          // a race to another removal answers 404, as one arriving second would
          // (#1064).
          // The grant is checked before the status, so a caller who may not
          // remove the date learns nothing of it: 403, never 400 (#677).
          const current = await readDateWithinCeiling(
            tx,
            { eventId, occurrenceId },
            deleteConditions,
            { status: true },
            'common.forbidden.remove',
          );
          await assertEventTakesPlanning(tx, eventId);

          assert(
            current.status !== OccurrenceStatus.Confirmed,
            new BadRequestException(t('errors.occurrence.confirmed_remove')),
          );

          // Under the lock, as updateOccurrence reads it (#1211).
          const canReadPolicy = await canReadEventPolicy(tx, this.abilityService, eventId);

          // The delete takes the date's lineup games with it, so they are read
          // first, to audit each one. Whether they were still ahead is a fact
          // of their date, so it holds for all of them: nobody is told of the
          // games of a date that was off or had started (#1310).
          const gamesWithDate = await tx.eventGame.findMany({
            where: { occurrenceId },
            select: LINEUP_GAME_SNAPSHOT_SELECT,
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          });
          const wereAhead =
            (await tx.eventGame.count({ where: { occurrenceId, ...lineupStillAhead(initiatedAt) } })) > 0;

          const removed = await tx.eventOccurrence.delete({
            where: { id: occurrenceId, AND: deleteConditions },
            include: { policy: { include: POLICY_VIEW_INCLUDE } },
          });

          // The date as it was when it went, live state included (#1747).
          return { removed, canReadPolicy, clock: await readLiveClock(tx, initiatedAt), gamesWithDate, wereAhead };
        }),
      );
      // Date first, then its games, so the audit order reads the way it happened.
      this.eventEmitter.emit(
        OccurrenceRemovedEvent.eventName,
        new OccurrenceRemovedEvent(
          {
            id: removed.id,
            eventId: removed.eventId,
            label: removed.label,
            startDate: removed.startDate,
            endDate: removed.endDate,
            status: removed.status,
          },
          initiatedAt,
        ),
      );
      emitRemovedGames(
        this.eventEmitter,
        eventId,
        gamesWithDate,
        LineupRemovalReason.DateRemoved,
        actingUserId,
        initiatedAt,
        wereAhead,
      );
      emitGamesNobodyBrings(this.eventEmitter, eventId, removedGames, actingUserId, initiatedAt);

      return toOccurrenceDetail(removed, { availabilityVotes, canReadPolicy, games }, clock);
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Removing occurrence ${occurrenceId} from event ${eventId}`,
        'common.forbidden.remove',
      );
    }
  }

  async confirmOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    return this.transitionStatus(
      eventId,
      occurrenceId,
      [OccurrenceStatus.Proposed],
      OccurrenceStatus.Confirmed,
      (decidedAt) => ({ confirmedAt: decidedAt }),
      { field: 'confirmedAt', refuseOncePassed: true },
    );
  }

  async declineOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    return this.transitionStatus(
      eventId,
      occurrenceId,
      [OccurrenceStatus.Proposed],
      OccurrenceStatus.Declined,
      (decidedAt) => ({ declinedAt: decidedAt }),
      { field: 'declinedAt' },
    );
  }

  /**
   * Cancels one date, with an optional reason, as cancelling its event
   * writes one on each date (#795). The event itself stays on, however many
   * of its dates are cancelled.
   */
  async cancelOccurrence(eventId: string, occurrenceId: string, reason?: string): Promise<OccurrenceDetail> {
    return this.transitionStatus(
      eventId,
      occurrenceId,
      [OccurrenceStatus.Confirmed],
      OccurrenceStatus.Cancelled,
      (decidedAt) => ({
        cancelledAt: decidedAt,
        cancelledById: this.abilityService.getActingUserId(),
        cancelReason: reason ?? null,
      }),
      { field: 'cancelledAt' },
    );
  }

  /**
   * The write ceiling of an edit: each field the request sends adds the
   * conditions of the permissions that cover it. A field no permission covers yields
   * the deny-all, which the CASL extension keeps, so the update finds no row
   * and answers 403 (#979). The keys are never empty, since
   * {@link updateOccurrence} refuses an empty patch first.
   *
   * The catalog binds every edit field to the same permissions, so the fields
   * mostly yield the same clauses. Each is kept once: repeating a clause in an
   * AND changes nothing but the size of the write's WHERE.
   */
  private editCeiling(dto: UpdateEventOccurrenceDto): Prisma.EventOccurrenceWhereInput[] {
    const clauses = Object.keys(dto).flatMap((field) =>
      // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
      this.abilityService.getCurrentResourceConditions(ResourceType.EventOccurrence, Action.update, field),
    );

    return clauses.filter((clause, index) => clauses.findIndex((kept) => isDeepStrictEqual(kept, clause)) === index);
  }

  /**
   * Moves a date from a status in `allowedFrom` to `newStatus`.
   *
   * `field` is the timestamp column this change writes. The write's ceiling
   * is built from it, as `status` is in all three permissions' lists and can't
   * tell them apart (#979).
   *
   * The caller's authority is decided before any of the date's state is.
   * The route's check is by type alone, so a grant on another event passes
   * it; every read of the date here carries the write's ceiling, so a caller
   * who may not make this change gets 403 whatever the date's status, never a
   * 400 that tells them where it is, as a removal answers (#677, #1747). A
   * date not in the event answers 404. The write repeats the ceiling.
   *
   * The write takes the event's row lock, `FOR NO KEY UPDATE`, as every
   * write to its dates does, the event's cancel included, and reads the
   * date's status again under it. The status read first answers the common
   * case early; the one under the lock is what the write meets. A transition
   * that loses a race answers as one arriving second would: a confirm of a
   * date the event's cancel declined meanwhile answers 400, even once the
   * event is reopened, rather than reviving the date (#795). The write
   * repeats the status it read.
   *
   * A cancelled or archived event refuses every transition
   * ({@link assertEventTakesPlanning}, #956), after the ceiling and before
   * the date's own state. A cancel leaves every date Cancelled or Declined,
   * and an archived event's dates have mostly passed, so judged the other way
   * round nearly every refusal would be about the date and never name the
   * event. The event is read beside each read of the date: before the lock to
   * answer early, and under it, where a cancel or archive can't slip in.
   *
   * With `refuseOncePassed`, a date that has passed answers 400, so a
   * confirm can't record a past date as one that is still ahead (#1005). The
   * status check comes first, so a date in the wrong status keeps its own
   * answer. The early read judges the date at `initiatedAt`; the one under
   * the lock judges it at `decidedAt`, the time the lock was taken, since the
   * lock may have waited.
   *
   * `stamps` builds the change's columns from `decidedAt`, which its domain
   * event carries too, as `readLiveClock` sets out for a write that stamps a
   * date: a host's open that committed while this change waited is never
   * stamped after it, so a cancelled date can't read as ending before it went
   * live (#1747).
   */
  private async transitionStatus(
    eventId: string,
    occurrenceId: string,
    allowedFrom: OccurrenceStatus[],
    newStatus: OccurrenceStatus,
    stamps: (decidedAt: Date) => Record<string, unknown>,
    { field, refuseOncePassed = false }: { field: OccurrenceStatusField; refuseOncePassed?: boolean },
  ): Promise<OccurrenceDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    // Status transitions are mutations → filter by `update`, not `read`, and
    // by the column this change writes, so a grant bound to another status
    // column doesn't pass it (#979).
    // eslint-disable-next-line no-restricted-syntax -- single-row read and write by id, not a collection read
    const ceiling = this.abilityService.getCurrentResourceConditions(
      ResourceType.EventOccurrence,
      Action.update,
      field,
    );

    // The date's status, read within the ceiling, so nothing of its state
    // reaches a caller who may not change it (#1747).
    const readStatus = (client: Prisma.TransactionClient) =>
      readDateWithinCeiling(
        client,
        { eventId, occurrenceId },
        ceiling,
        { id: true, ...EVENT_STATUS_DATE_SELECT },
        'common.forbidden.update',
      );

    const transition = { allowedFrom, newStatus };
    const existing = await readStatus(this.db);
    await assertEventTakesPlanning(this.db, eventId);
    assertTransitionAllowed(existing, transition);

    if (refuseOncePassed) {
      assertDateNotPassed(existing, initiatedAt, 'confirm_date_passed');
    }

    // Read before the write, which changes neither, so a failed read leaves
    // the occurrence as it was.
    const [{ availabilityVotes, games }] = await withVotesAndGames(this.db, this.scopeComposer, [existing]);

    try {
      const { before, updated, canReadPolicy, clock } = await this.db.$transaction(async (tx) => {
        // The row lock a date write takes, so a transition takes its turn
        // with them. A share first would not do: two transitions each holding
        // one and waiting to raise it would wait on each other. One queued
        // behind the event's delete answers 404 (#1065).
        await lockLiveEventDates(tx, eventId);
        const decidedAt = new Date();

        const current = await readStatus(tx);
        await assertEventTakesPlanning(tx, eventId);
        assertTransitionAllowed(current, transition);

        if (refuseOncePassed) {
          assertDateNotPassed(current, decidedAt, 'confirm_date_passed');
        }

        // Under the lock, as updateOccurrence reads it (#1211).
        const canReadPolicy = await canReadEventPolicy(tx, this.abilityService, eventId);

        const written = await tx.eventOccurrence.update({
          where: {
            id: occurrenceId,
            status: current.status,
            AND: ceiling,
          },
          data: { status: newStatus, ...stamps(decidedAt) },
          include: { policy: { include: POLICY_VIEW_INCLUDE } },
        });

        // A cancelled date that was live reads as ended from its cancel, so
        // its live state is worked out from the row as written (#1747).
        return { before: current, updated: written, canReadPolicy, clock: await readLiveClock(tx, decidedAt) };
      });

      const domainEvent =
        newStatus === OccurrenceStatus.Confirmed
          ? OccurrenceEvents.OccurrenceConfirmed
          : newStatus === OccurrenceStatus.Declined
            ? OccurrenceEvents.OccurrenceDeclined
            : OccurrenceEvents.OccurrenceCancelled;

      this.eventEmitter.emit(
        domainEvent,
        new OccurrenceStatusChangedEvent(
          { id: occurrenceId, eventId, status: before.status },
          { id: updated.id, eventId: updated.eventId, status: updated.status },
          { occurrenceLabel: updated.label, actingUserId },
          clock.now,
        ),
      );

      return toOccurrenceDetail(updated, { availabilityVotes, canReadPolicy, games }, clock);
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Transitioning occurrence ${occurrenceId} to ${newStatus}`,
        'common.forbidden.update',
      );
    }
  }

  async submitAvailability(
    eventId: string,
    occurrenceId: string,
    dto: SubmitAvailabilityDto,
  ): Promise<EventAvailabilityVote> {
    const initiatedAt = new Date();
    const attendeeId = await resolveActingAttendeeId(this.db, this.abilityService, eventId);

    // The route's policy check judges the vote by type alone, and an event
    // role is rendered once per attendance, so a vote grant from any event the
    // actor attends passes it. Bind it to the vote about to be written: the
    // actor's attendee row in this event.
    this.abilityService.assertCurrentActorCan(Action.create, ResourceType.EventAvailabilityVote, {
      occurrenceId,
      attendeeId,
      attendee: { userId: this.abilityService.getActingUserId(), eventId },
    });

    const occurrence = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true, ...OCCURRENCE_VOTE_STATE_SELECT },
    });

    assert(occurrence, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));
    // The event answers before the date, as for a status change: its cancel or
    // archive is usually why the date takes no votes (#956).
    await assertEventTakesPlanning(this.db, eventId);
    assertTakesVotes(occurrence, initiatedAt);

    const { vote, existingVote } = await this.db.$transaction(async (tx) => {
      await shareLiveEvent(tx, eventId);
      await assertEventTakesPlanning(tx, eventId);

      // The checks above can be overtaken: a confirm, or an edit moving the
      // date into the past, commits between them and the write (#1005).
      // Under the share lock, which those writes' row locks conflict with,
      // the vote waits for them and then sees the date as they left it. Votes
      // share the lock, so they don't wait on each other.
      const [current] = await tx.$queryRaw<OccurrenceVoteState[]>(Prisma.sql`
        SELECT status, start_date AS "startDate", end_date AS "endDate"
        FROM event_occurrences WHERE id = ${occurrenceId} FOR SHARE
      `);

      assert(current, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));
      assertTakesVotes(current, new Date());

      // Pre-read classifies create vs update for the audit before-snapshot.
      // Best-effort: the unique (occurrence, attendee) key means only the
      // same attendee can race this row (double-submit / retry), and in that
      // narrow window the event may label a re-vote as a create or carry a
      // slightly stale before. The upsert itself is always correct.
      const existingVote = await tx.eventAvailabilityVote.findUnique({
        where: { occurrenceId_attendeeId: { occurrenceId, attendeeId } },
        select: { id: true, response: true },
      });

      const vote = await tx.eventAvailabilityVote.upsert({
        where: {
          occurrenceId_attendeeId: { occurrenceId, attendeeId },
        },
        create: {
          occurrence: { connect: { id: occurrenceId } },
          attendee: { connect: { id: attendeeId } },
          response: dto.response,
        },
        update: {
          response: dto.response,
        },
      });

      return { vote, existingVote };
    });

    this.eventEmitter.emit(
      AvailabilityVoteSubmittedEvent.eventName,
      new AvailabilityVoteSubmittedEvent(
        existingVote ? { id: existingVote.id, response: existingVote.response } : null,
        existingVote
          ? { id: vote.id, response: vote.response }
          : { id: vote.id, occurrenceId: vote.occurrenceId, attendeeId: vote.attendeeId, response: vote.response },
        initiatedAt,
      ),
    );

    return vote;
  }

  /**
   * UNBOUNDED, knowingly (#404). Every occurrence of the event, every
   * availability vote on each, and every attendee — the same shape of read
   * `getOccurrences` above was paginated to remove, and on a big event the
   * larger of the two. An event has at most 100 occurrences (#1935), but its
   * attendees, and so its votes, have no limit.
   *
   * Not fixed under #372 because paging a SUMMARY makes it wrong rather than
   * partial: the counts below are over the whole event, and half a summary
   * answers a question nobody asked. The fix is an aggregate in the database
   * (`groupBy` on the votes), which changes what this route serves. #404 owns
   * it.
   *
   * Attendees, occurrences and votes each compose the caller's ceiling (#512).
   * The route's guard checks only the type, `can(read, EventAvailabilityVote)`,
   * which every event role passes for any event, so the query is where the
   * path's event meets the caller's own. The attendee half used to AND no
   * ceiling at all, which let an attendee of one event read another event's
   * attendance counts. Each collection now counts only the rows the caller may
   * read, so an event whose attendees or occurrences are outside the caller's
   * ceiling answers zero counts, like the sibling lists' empty page:
   * `assertEventExists` checks only that the event exists. Being able to read
   * the Event row itself reaches none of them. A friend of the host, or a
   * household guest, reads the event's occurrences but not its attendees or
   * votes (#560), so their summary lists each occurrence with zero counts.
   *
   * The votes are read on their own and matched in memory to the attendees
   * and occurrences read beside them, so every ceiling here sits in a
   * top-level `where`. That is the only place `DatabaseService`'s CASL
   * extension turns a deny-all, CASL's `{ OR: [] }`, into no rows. Inside an
   * `include`'s filter, Prisma drops it (prisma#21856), and the votes it was
   * meant to clip all come back.
   *
   * The match also keeps the numbers about the same people. `pendingVotes`
   * and `participationRate` divide votes by `eligibleVoters`, so a vote whose
   * attendee the attendee read did not return is never counted, even one
   * cast between the reads. Every user role binds all three reads to the same
   * event or household; an API key holding a subset of them is the caller
   * this protects.
   *
   * Each entry carries its date's live state and end, all worked out on one
   * clock read beside the dates (#1747).
   */
  async getAvailabilitySummary(eventId: string): Promise<AvailabilitySummary> {
    const now = new Date();
    await assertEventExists(this.db, eventId);

    const [attendees, occurrences, votes, clock] = await Promise.all([
      this.db.eventAttendee.findMany({
        where: this.scopeComposer.compose(ResourceType.EventAttendee, Action.read, { eventId, ...NOT_REMOVED }),
        select: { id: true, status: true, removedAt: true, ...voterGrantSelect(AVAILABILITY_VOTE_SLUG) },
      }),
      this.db.eventOccurrence.findMany({
        where: this.scopeComposer.compose(ResourceType.EventOccurrence, Action.read, { eventId }),
        orderBy: OCCURRENCE_ORDER,
      }),
      this.db.eventAvailabilityVote.findMany({
        where: this.scopeComposer.compose(ResourceType.EventAvailabilityVote, Action.read, {
          occurrence: { is: { eventId } },
        }),
        select: { occurrenceId: true, attendeeId: true, response: true },
      }),

      readLiveClock(this.db, now),
    ]);

    // An attendee who is not attending keeps their votes, and the summary
    // lists them, marked as not counting; none of the counts includes them
    // (#551). Nor does it count an attendee whose event role can't vote on
    // dates, such as a spectator: their votes are listed the same way (#759).
    // A removed attendee is not read at all.
    const attendeeById = new Map(attendees.map((a) => [a.id, a]));
    const votesByOccurrence = groupByOccurrence(
      votes.flatMap((vote) => {
        const attendee = attendeeById.get(vote.attendeeId);
        return attendee ? [{ ...vote, eligible: countsAsVoter(attendee) }] : [];
      }),
    );

    const registered = attendees.filter((a) => a.userId !== null);
    const guests = attendees.filter((a) => a.userId === null);
    const eligibleVoters = attendees.filter(countsAsVoter).length;

    const byStatus = {
      attending: 0,
      invited: 0,
      maybe: 0,
      notAttending: 0,
    };

    for (const attendee of attendees) {
      switch (attendee.status) {
        case EventParticipationStatus.Attending:
          byStatus.attending++;
          break;
        case EventParticipationStatus.Invited:
          byStatus.invited++;
          break;
        case EventParticipationStatus.Maybe:
          byStatus.maybe++;
          break;
        case EventParticipationStatus.NotAttending:
          byStatus.notAttending++;
          break;
      }
    }

    const occurrenceEntries: AvailabilitySummaryEntry[] = occurrences.map((occ) => {
      const occurrenceVotes = votesByOccurrence.get(occ.id) ?? [];
      let available = 0;
      let maybe = 0;
      let unavailable = 0;

      const countedVotes = occurrenceVotes.filter((vote) => vote.eligible);

      for (const vote of countedVotes) {
        switch (vote.response) {
          case AvailabilityResponse.Available:
            available++;
            break;
          case AvailabilityResponse.Maybe:
            maybe++;
            break;
          case AvailabilityResponse.Unavailable:
            unavailable++;
            break;
        }
      }

      const totalVotes = countedVotes.length;

      return {
        occurrenceId: occ.id,
        label: occ.label,
        startDate: occ.startDate,
        endDate: occ.endDate,
        status: occ.status,
        ...deriveLiveState(occ, clock),
        available,
        maybe,
        unavailable,
        totalVotes,
        pendingVotes: Math.max(0, eligibleVoters - totalVotes),
        participationRate: eligibleVoters > 0 ? Math.round((totalVotes / eligibleVoters) * 100) / 100 : 0,
        voters: occurrenceVotes.map((v) => ({
          attendeeId: v.attendeeId,
          response: v.response,
          eligible: v.eligible,
        })),
      } satisfies AvailabilitySummaryEntry;
    });

    return {
      attendees: {
        total: attendees.length,
        registered: registered.length,
        guests: guests.length,
        byStatus,
      },
      eligibleVoters,
      occurrences: occurrenceEntries,
    } satisfies AvailabilitySummary;
  }
}

/** The timestamp column each status change writes, which its permission is bound to (#979). */
type OccurrenceStatusField = 'confirmedAt' | 'declinedAt' | 'cancelledAt';

/** A date status transition: the statuses it may start from, and the one it moves to. */
interface StatusTransition {
  allowedFrom: OccurrenceStatus[];
  newStatus: OccurrenceStatus;
}

/**
 * 400 with its own code for a date that has passed (#1005). Edit and remove
 * stay open, so a host can move the date later and it takes votes and
 * confirms again.
 */
function assertDateNotPassed(date: DateWindow, now: Date, key: 'vote_date_passed' | 'confirm_date_passed'): void {
  if (hasDatePassed(date, now)) {
    throw new CodedHttpException(Http.BadRequest, 'OCCURRENCE_DATE_PASSED', t(`errors.occurrence.${key}`));
  }
}

/**
 * The columns a vote's checks read from its date. Its own, not the event
 * status's, which now reads whether the date is live too (#1747).
 */
const OCCURRENCE_VOTE_STATE_SELECT = { status: true, startDate: true, endDate: true } as const;

type OccurrenceVoteState = Pick<EventOccurrence, keyof typeof OCCURRENCE_VOTE_STATE_SELECT>;

/**
 * 400 for a date that takes no votes: one that isn't Proposed, or one that
 * has passed at `now` (#1005).
 */
function assertTakesVotes(date: OccurrenceVoteState, now: Date): void {
  if (date.status !== OccurrenceStatus.Proposed) {
    throw occurrenceNotProposed(date.status);
  }

  assertDateNotPassed(date, now, 'vote_date_passed');
}

/** 400 for a date whose status the transition can't start from. */
function assertTransitionAllowed(
  occurrence: { status: OccurrenceStatus },
  { allowedFrom, newStatus }: StatusTransition,
): void {
  assert(
    allowedFrom.includes(occurrence.status),
    // The status and the target are fields, not words in the message, and the
    // list of statuses it could start from stays out of it (#1114).
    occurrenceTransitionRefused(occurrence.status, newStatus),
  );
}

/**
 * Whether a patch moves a date's start or end: names either with a value other
 * than the one stored (#1747). A patch that re-sends the stored times moves
 * nothing.
 */
function movesSchedule(existing: DateWindow, dto: Pick<UpdateEventOccurrenceDto, 'startDate' | 'endDate'>): boolean {
  const moves = (key: keyof DateWindow) =>
    dto[key] !== undefined && (dto[key]?.getTime() ?? null) !== (existing[key]?.getTime() ?? null);

  return moves('startDate') || moves('endDate');
}
