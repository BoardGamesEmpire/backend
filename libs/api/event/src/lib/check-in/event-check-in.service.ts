import type { EventAttendee, EventCheckIn } from '@bge/database';
import {
  Action,
  DatabaseService,
  EventParticipationStatus,
  OccurrenceStatus,
  Prisma,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, resolveActingUserIdOrNull, ScopeComposer } from '@bge/permissions';
import type { PaginatedRows, PaginationQueryDto } from '@bge/shared';
import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import assert from 'node:assert';
import { readableAttendees } from '../attendee/attendee-summary';
import { assertEventExists, resolveActingAttendeeId } from '../event-access.helpers';
import { OccurrenceEvents } from '../occurrence/constants';
import { rethrowDateWriteFailure } from '../occurrence/date-write';
import { OccurrenceLiveChangedEvent } from '../occurrence/events/occurrence.events';
import type { LiveClock } from '../occurrence/live-state';
import { LIVE_STATE_DATE_SELECT, readLiveClock } from '../occurrence/live-state';
import { shareLiveEvent } from '../utils/lock-live-event.util';
import { assertDateTakesCheckIn } from './assert-date-takes-check-in';
import {
  checkInAlreadyExists,
  checkInAttendeeRemoved,
  checkInNotAttending,
  checkInNotFound,
} from './check-in-refusals';
import type { CheckInView } from './check-in-view';
import { withAttendees } from './check-in-view';
import type { CreateCheckInDto } from './dto/create-check-in.dto';
import { CheckedInEvent, CheckInUndoneEvent } from './events/check-in.events';

/**
 * What {@link EventCheckInService.checkInWithin} did (#1748). `created` is
 * false for an attendee who was checked in already, which writes nothing.
 * `opened` says the check-in made the date live, so the caller announces the
 * open once its own write has committed.
 */
export type CheckInOutcome = { checkIn: EventCheckIn; created: true; opened: boolean } | { created: false };

/**
 * Check-ins to a date of an event (#1748): an attendee's recorded arrival.
 * Attendees check themselves in, hosts check anyone in and undo a check-in,
 * and the first check-in to a date nobody has opened makes it live.
 *
 * A check-in is its own record. It never changes the attendee's RSVP, and an
 * undo never takes back that the date went live.
 */
@Injectable()
export class EventCheckInService {
  private readonly logger = new Logger(EventCheckInService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * The check-ins to a date, in the order they were made (#1748). A removed
   * attendee's check-in stays listed: who came stays true.
   */
  async listCheckIns(
    eventId: string,
    occurrenceId: string,
    pagination: PaginationQueryDto,
  ): Promise<PaginatedRows<CheckInView>> {
    await assertEventExists(this.db, eventId);

    const date = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true },
    });
    assert(date, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

    const where = this.scopeComposer.compose(ResourceType.EventCheckIn, Action.read, {
      occurrenceId,
      occurrence: { is: { eventId } },
    });

    const [rows, total] = await this.db.$transaction(
      [
        this.db.eventCheckIn.findMany({
          where,
          // Two check-ins can share a time, and `id` keeps their order the
          // same between requests.
          orderBy: [{ checkedInAt: 'asc' }, { id: 'asc' }],
          skip: pagination.skip,
          take: pagination.pageSize,
        }),

        this.db.eventCheckIn.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows: await withAttendees(this.db, this.scopeComposer, rows), total };
  }

  /**
   * Checks an attendee in to a date (#1748): the acting user when the request
   * names nobody, or names their own attendee row, and otherwise the attendee
   * it names, which takes a host's grant.
   *
   * The actor's authority is decided first, on the row about to be written,
   * and before any of the date's state, so a caller who may not make this
   * check-in gets 403 and never a 400 that tells them whether the date is
   * live, ended or confirmed (#677, #1747). It is decided before the 404 for
   * an attendee who isn't in the event too, so only a caller who may check
   * anyone in to this event's dates learns whether an attendee id is in it.
   *
   * The date is read under the event's row lock, taken as a share. A host's
   * open, end and reopen, a change to a date's status, and the event's cancel
   * all take that row `FOR NO KEY UPDATE`, which a share conflicts with, so
   * each takes turns with a check-in and the check-in judges the date they
   * left. Check-ins share the lock and don't wait on each other; two first
   * check-ins are settled by the write that makes the date live
   * ({@link checkInWithin}). The date is judged, and the check-in stamped, at
   * the time the request began, as `readLiveClock` sets out.
   */
  async checkIn(eventId: string, occurrenceId: string, dto: CreateCheckInDto): Promise<CheckInView> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);

    // Nobody named is the acting user, who has an attendee row only as an
    // attendee of this event.
    const attendeeId = dto.attendeeId ?? (await resolveActingAttendeeId(this.db, this.abilityService, eventId));

    // Within the date's event: a host's grant binds only the date's event, so
    // an attendee row of another event must not reach the write. A removed
    // attendee is read too, and gets a refusal of its own below.
    const attendee = await this.db.eventAttendee.findUnique({
      where: { id: attendeeId, eventId },
      select: { id: true, eventId: true, userId: true, status: true, removedAt: true },
    });

    // A guest added by name has no user, so nobody checks in as them. Nor as
    // an attendee who isn't in the event.
    const attendeeUserId = attendee?.userId ?? null;
    const by = attendeeUserId !== null && attendeeUserId === actingUserId ? 'self' : 'host';

    // The route's policy check judges a create by type alone, and an event
    // role is rendered for every event the actor attends, so on its own it
    // lets a participant of any event check in anyone anywhere. Bind it to
    // the row about to be written: the self grant names the actor's own
    // attendee row and the event, a host's the date's event (#458). The date
    // is read below as one of this event's, so the subject can say so here.
    //
    // It runs before the 404 below, on a subject that has no user when the
    // attendee isn't in the event. No self grant matches that, so only a
    // caller who may check anyone in to this event's dates gets as far as
    // being told the attendee isn't here.
    this.abilityService.assertCurrentActorCan(Action.create, ResourceType.EventCheckIn, {
      occurrenceId,
      attendeeId,
      attendee: { userId: attendeeUserId, eventId },
      occurrence: { eventId },
    });

    assert(attendee, new NotFoundException(t('errors.attendee.not_found', { attendeeId, eventId })));

    if (attendee.removedAt !== null) {
      throw checkInAttendeeRemoved();
    }

    // The RSVP is the event-wide one until each date has its own (#680), and
    // it stops only the attendee themselves: a host who sees them arrive
    // checks them in whatever they answered.
    if (by === 'self' && attendee.status === EventParticipationStatus.NotAttending) {
      throw checkInNotAttending();
    }

    let written: { checkIn: CheckInView; date: DateUnderLock; opened: boolean };

    try {
      written = await this.db.$transaction(async (tx) => {
        await shareLiveEvent(tx, eventId);

        const date = await tx.eventOccurrence.findUnique({
          where: { id: occurrenceId, eventId },
          select: DATE_UNDER_LOCK_SELECT,
        });
        assert(date, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

        const clock = await readLiveClock(tx, initiatedAt);
        assertDateTakesCheckIn(date, clock, by);

        // Read before the write, so the write's row locks are held no
        // longer than the write, and in its transaction, so a failed read
        // leaves no check-in the caller was never told of.
        const named = await readableAttendees(tx, this.scopeComposer, [attendee.id]);

        const outcome = await this.checkInWithin(tx, { id: occurrenceId, eventId }, attendee, actingUserId, clock);

        if (!outcome.created) {
          throw checkInAlreadyExists();
        }

        return {
          checkIn: { ...outcome.checkIn, attendee: named.get(attendee.id) ?? null },
          date,
          opened: outcome.opened,
        };
      });
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Checking attendee ${attendee.id} in to occurrence ${occurrenceId} of event ${eventId}`,
        'common.forbidden.update',
      );
    }

    const { checkIn, date, opened } = written;

    this.eventEmitter.emit(CheckedInEvent.eventName, new CheckedInEvent(snapshotOf(checkIn), initiatedAt));

    if (opened) {
      // The same event a host's open emits, so the audit log and every
      // listener see one kind of open. `via` tells them apart: this one
      // notifies nobody (#1747).
      this.eventEmitter.emit(
        OccurrenceEvents.OccurrenceOpened,
        new OccurrenceLiveChangedEvent(
          { id: occurrenceId, eventId, openedAt: date.openedAt, endedAt: date.endedAt, reopenedAt: date.reopenedAt },
          {
            id: occurrenceId,
            eventId,
            openedAt: checkIn.checkedInAt,
            endedAt: date.endedAt,
            reopenedAt: date.reopenedAt,
          },
          { occurrenceLabel: date.label, actingUserId, via: 'check_in' },
          initiatedAt,
        ),
      );
    }

    return checkIn;
  }

  /**
   * Writes a check-in inside the caller's transaction, and makes the date
   * live when it is the first to a date nobody has opened (#1748). For
   * {@link checkIn}, and for a write that checks an attendee in as part of
   * its own.
   *
   * The caller holds the event's row lock, has checked that the date takes a
   * check-in at `clock.now` ({@link assertDateTakesCheckIn}), and emits the
   * domain events once its transaction commits. Nothing here announces
   * anything.
   *
   * `attendee` is the attendee's row as the caller read it: an attendee of
   * the date's event who hasn't been removed. Nothing in the database ties a
   * check-in's attendee to its date's event, since the two are separate keys,
   * so this is asserted here rather than left to each caller: one that passes
   * an attendee of another event, or a removed one, fails loudly and writes
   * nothing. The row is the caller's read, so a removal that lands after it
   * isn't seen, and the check-in then counts as made just before the removal.
   *
   * An attendee who is checked in already is skipped, never raised: a failed
   * unique key would end the caller's transaction, so the write is `ON
   * CONFLICT DO NOTHING` and the outcome says nothing was created.
   *
   * The stamp matches only a Confirmed date nobody has opened, so `openedAt`
   * is written once and never moved: of two first check-ins, which share the
   * event's lock, the second waits on the date's row, matches nothing and
   * opens nothing. Who opened the date stays empty, since nobody did: the
   * check-in says who arrived.
   */
  async checkInWithin(
    tx: Prisma.TransactionClient,
    occurrence: { eventId: string; id: string },
    attendee: Pick<EventAttendee, 'eventId' | 'id' | 'removedAt'>,
    checkedInById: string | null,
    clock: LiveClock,
  ): Promise<CheckInOutcome> {
    assert(
      attendee.eventId === occurrence.eventId && attendee.removedAt === null,
      `A check-in needs a current attendee of the date's event: attendee ${attendee.id} isn't one of event ${occurrence.eventId}`,
    );

    const [checkIn] = await tx.eventCheckIn.createManyAndReturn({
      data: [{ occurrenceId: occurrence.id, attendeeId: attendee.id, checkedInAt: clock.now, checkedInById }],
      skipDuplicates: true,
    });

    if (checkIn === undefined) {
      return { created: false };
    }

    const { count } = await tx.eventOccurrence.updateMany({
      where: { id: occurrence.id, eventId: occurrence.eventId, status: OccurrenceStatus.Confirmed, openedAt: null },
      data: { openedAt: clock.now },
    });

    return { checkIn, created: true, opened: count === 1 };
  }

  /**
   * Undoes a check-in, which deletes it (#1748). The date stays as it is: one
   * that went live on this check-in stays live, since it did go live and a
   * host can end it. Nothing of the date's state is read, so a host can
   * correct who came after the date has ended.
   *
   * The check-in is read within the caller's delete ceiling, under the
   * event's row lock as a share. One outside the ceiling answers 403 when it
   * is one of this date's, and 404 when it isn't. Undos don't wait on each
   * other, so the delete repeats the ceiling and the date, and one that lost
   * a race to another answers 404, as one arriving second would (#1064).
   */
  async undoCheckIn(eventId: string, occurrenceId: string, checkInId: string): Promise<CheckInView> {
    const initiatedAt = new Date();
    let undone: CheckInView;

    try {
      undone = await this.db.$transaction(async (tx) => {
        await shareLiveEvent(tx, eventId);

        // eslint-disable-next-line no-restricted-syntax -- single-row read and delete by id, not a collection read
        const ceiling = this.abilityService.getCurrentResourceConditions(ResourceType.EventCheckIn, Action.delete);
        const ofDate = { id: checkInId, occurrenceId, occurrence: { is: { eventId } } };

        const existing = await tx.eventCheckIn.findUnique({ where: { ...ofDate, AND: ceiling } });

        if (!existing) {
          const present = await tx.eventCheckIn.findUnique({ where: ofDate, select: { id: true } });
          assert(present, checkInNotFound());
          throw new ForbiddenException(t('common.forbidden.remove'));
        }

        // Read before the delete, in its transaction, so a failed read
        // leaves the check-in where it was.
        const [checkIn] = await withAttendees(tx, this.scopeComposer, [existing]);

        const { count } = await tx.eventCheckIn.deleteMany({ where: { id: checkInId, occurrenceId, AND: ceiling } });
        assert(count === 1, checkInNotFound());

        return checkIn;
      });
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Undoing check-in ${checkInId} to occurrence ${occurrenceId} of event ${eventId}`,
        'common.forbidden.remove',
      );
    }

    this.eventEmitter.emit(CheckInUndoneEvent.eventName, new CheckInUndoneEvent(snapshotOf(undone), initiatedAt));

    return undone;
  }
}

/** What a check-in reads of its date under the event's lock: its label, for the open it may cause, and its live state. */
const DATE_UNDER_LOCK_SELECT = {
  id: true,
  label: true,
  ...LIVE_STATE_DATE_SELECT,
} as const satisfies Prisma.EventOccurrenceSelect;

type DateUnderLock = Prisma.EventOccurrenceGetPayload<{ select: typeof DATE_UNDER_LOCK_SELECT }>;

/** A check-in's own columns, as the audit log keeps them: without the attendee it is served with. */
function snapshotOf(checkIn: EventCheckIn): EventCheckIn {
  const { id, occurrenceId, attendeeId, checkedInAt, checkedInById } = checkIn;

  return { id, occurrenceId, attendeeId, checkedInAt, checkedInById };
}
