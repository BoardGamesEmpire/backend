import type { EventAttendee, EventCheckIn, EventOccurrence } from '@bge/database';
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
import { assertEventNotArchived } from '../lifecycle/event-lifecycle.helpers';
import { OccurrenceEvents } from '../occurrence/constants';
import { readWithinCeiling, rethrowDateWriteFailure } from '../occurrence/date-write';
import { liveSnapshotOf, OccurrenceLiveChangedEvent } from '../occurrence/events/occurrence.events';
import type { LiveClock } from '../occurrence/live-state';
import { LIVE_STATE_DATE_SELECT, readLiveClock } from '../occurrence/live-state';
import { assertDateNotEnded } from '../occurrence/live/assert-date-not-ended';
import { shareLiveEvent } from '../utils/lock-live-event.util';
import { assertDateTakesCheckIn } from './assert-date-takes-check-in';
import type { CheckInBy } from './check-in-refusals';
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
   * The acting user's row is held `FOR KEY SHARE` first, then the event's
   * row as a share, then the attendee's row as a share, in the order
   * `shareLiveEvent` sets out. An actor whose account was deleted since the
   * request began finds no row there, and is refused with 403 before anything
   * is written. The attendee is read again under its share,
   * which an RSVP and a removal each wait on, since each updates the row: one
   * that committed after the first read is refused here, and none can land
   * before the check-in commits. The date is read under the event's share. A
   * host's open, end and reopen, a change to a
   * date's status, and the event's cancel all take the event's row `FOR NO
   * KEY UPDATE`, which a share conflicts with, so each takes turns with a
   * check-in and the check-in judges the date they left. Check-ins share the
   * lock and don't wait on each other; two first check-ins are settled by the
   * write that makes the date live ({@link checkInWithin}). The date is
   * judged, and the check-in stamped, at the time the shares were taken, as
   * `readLiveClock` sets out for a write that stamps a date's live state: a
   * host's reopen that committed while the check-in waited is never stamped
   * after it.
   */
  async checkIn(eventId: string, occurrenceId: string, dto: CreateCheckInDto): Promise<CheckInView> {
    // A missing event answers 404 first, as the list does, rather than the
    // 403 of a caller who attends nothing there.
    await assertEventExists(this.db, eventId);
    const { attendee, by, actingUserId } = await this.resolveTarget(eventId, occurrenceId, dto);

    let written: { checkIn: CheckInView; date: DateUnderLock; decidedAt: Date; opened: boolean };

    try {
      written = await this.db.$transaction(async (tx) => {
        // First, as a chat write takes it: the account's deletion locks this
        // row before the attendee's, and the attendee's share below would
        // otherwise take the two the other way round (#1748). An account
        // deleted since the request began has no row to hold, and nobody to
        // record as who checked the attendee in: the write is refused as one
        // its actor may no longer make, rather than failing on the foreign key.
        if (actingUserId !== null) {
          const accounts = await tx.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM users WHERE id = ${actingUserId} FOR KEY SHARE`,
          );
          assert(accounts.length === 1, new ForbiddenException(t('common.forbidden.create')));
        }

        await shareLiveEvent(tx, eventId);
        const current = await shareAttendee(tx, attendee.id, eventId);
        assertAttendeeTakesCheckIn(current, by);
        const decidedAt = new Date();

        const date = await tx.eventOccurrence.findUnique({
          where: { id: occurrenceId, eventId },
          select: DATE_UNDER_LOCK_SELECT,
        });
        assert(date, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

        // An archived event is put away, so none of its dates takes a
        // check-in, which could make one live (#1748).
        await assertEventNotArchived(tx, eventId);

        const clock = await readLiveClock(tx, decidedAt);
        assertDateTakesCheckIn(date, clock, by);

        // Read before the write, so the write's row locks are held no
        // longer than the write, and in its transaction, so a failed read
        // leaves no check-in the caller was never told of.
        const named = await readableAttendees(tx, this.scopeComposer, [attendee.id]);

        const outcome = await this.checkInWithin(
          tx,
          date,
          { ...attendee, removedAt: current.removedAt },
          actingUserId,
          clock,
        );

        if (!outcome.created) {
          throw checkInAlreadyExists();
        }

        return {
          checkIn: { ...outcome.checkIn, attendee: named.get(attendee.id) ?? null },
          date,
          decidedAt,
          opened: outcome.opened,
        };
      });
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `Checking attendee ${attendee.id} in to occurrence ${occurrenceId} of event ${eventId}`,
        'common.forbidden.create',
      );
    }

    const { checkIn, date, decidedAt, opened } = written;

    this.eventEmitter.emit(CheckedInEvent.eventName, new CheckedInEvent(snapshotOf(checkIn), decidedAt));

    if (opened) {
      this.emitOpened(eventId, date, checkIn, actingUserId, decidedAt);
    }

    return checkIn;
  }

  /**
   * Who {@link checkIn} checks in, by whose rules, and on whose authority
   * (#1748): the attendee's row, read within the date's event, `self` or
   * `host`, and the acting user, or `null` when the actor is not a user
   * (#802). It refuses a caller who may not check this attendee in with 403,
   * then an attendee who isn't in the event with 404, then the attendee's own
   * refusals, all before anything of the date is read.
   */
  private async resolveTarget(
    eventId: string,
    occurrenceId: string,
    dto: CreateCheckInDto,
  ): Promise<{ actingUserId: string | null; attendee: CheckInTarget; by: CheckInBy }> {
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

    // An attendee without an account has no user, so nobody checks in as
    // them. Nor as an attendee who isn't in the event.
    const attendeeUserId = attendee?.userId ?? null;
    const by = attendeeUserId !== null && attendeeUserId === actingUserId ? 'self' : 'host';

    // The route's policy check judges a create by type alone, and an event
    // role is rendered for every event the actor attends, so on its own it
    // lets a participant of any event check in anyone anywhere. Bind it to
    // the row about to be written: the self grant names the actor's own
    // attendee row and the event, a host's the date's event (#458). The date
    // is read later as one of this event's, so the subject can say so here.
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

    // Refused here before any lock is taken, and again under the attendee's
    // share in the write, where an RSVP or a removal that came between is
    // seen.
    assertAttendeeTakesCheckIn(attendee, by);

    return { actingUserId, attendee, by };
  }

  /**
   * Announces that a check-in made the date live (#1748), once its write has
   * committed. It is the same event a host's open emits, so the audit log and
   * every listener see one kind of open. `via` tells them apart: this one
   * notifies nobody (#1747).
   */
  private emitOpened(
    eventId: string,
    date: DateUnderLock,
    checkIn: CheckInView,
    actingUserId: string | null,
    initiatedAt: Date,
  ): void {
    this.eventEmitter.emit(
      OccurrenceEvents.OccurrenceOpened,
      new OccurrenceLiveChangedEvent(
        liveSnapshotOf({ ...date, eventId }),
        liveSnapshotOf({ ...date, eventId, openedAt: checkIn.checkedInAt }),
        { occurrenceLabel: date.label, actingUserId, via: 'check_in' },
        initiatedAt,
      ),
    );
  }

  /**
   * Writes a check-in inside the caller's transaction, and makes the date
   * live when it is the first to a date nobody has opened (#1748). For
   * {@link checkIn}, and for a write that checks an attendee in as part of
   * its own, such as taking a seat at a table (#1751), whose caller runs
   * {@link assertDateTakesCheckIn} itself first.
   *
   * The caller holds the event's row lock, has checked that the date takes a
   * check-in at `clock.now` ({@link assertDateTakesCheckIn}), and emits the
   * domain events once its transaction commits. Nothing here announces
   * anything.
   *
   * `date` is the date's row as the caller read it under the event's share,
   * and `attendee` the attendee's row as the caller read it under its own
   * share, taken after the event's: an attendee of the date's event who
   * hasn't been removed. The share keeps a removal from landing before the
   * caller commits, since a removal updates the row. Nothing in the database
   * ties a check-in's attendee to its date's event, since the two are
   * separate keys, so this is asserted here on the two rows rather than left
   * to each caller: one that passes an attendee of another event than the
   * date's, or a removed one, fails loudly and writes nothing.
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
    date: Pick<EventOccurrence, 'eventId' | 'id'>,
    attendee: Pick<EventAttendee, 'eventId' | 'id' | 'removedAt'>,
    checkedInById: string | null,
    clock: LiveClock,
  ): Promise<CheckInOutcome> {
    const { id: occurrenceId, eventId } = date;
    assert(
      attendee.eventId === eventId && attendee.removedAt === null,
      `A check-in needs a current attendee of the date's event: attendee ${attendee.id} is event ${attendee.eventId}'s, not occurrence ${occurrenceId}'s event ${eventId}, or was removed from it`,
    );

    const [checkIn] = await tx.eventCheckIn.createManyAndReturn({
      data: [{ occurrenceId, attendeeId: attendee.id, checkedInAt: clock.now, checkedInById }],
      skipDuplicates: true,
    });

    if (checkIn === undefined) {
      return { created: false };
    }

    const { count } = await tx.eventOccurrence.updateMany({
      where: { id: occurrenceId, eventId, status: OccurrenceStatus.Confirmed, openedAt: null },
      data: { openedAt: clock.now },
    });

    return { checkIn, created: true, opened: count === 1 };
  }

  /**
   * Undoes a check-in, which deletes it (#1748). The date stays as it is: one
   * that went live on this check-in stays live, since it did go live and a
   * host can end it.
   *
   * An ended date takes no undo, as it takes no other change but a play
   * (`assertDateNotEnded`, #1747): a host reopens it to correct who came. A
   * date cancelled while it was live can't be reopened, so its check-ins stay
   * as they were.
   *
   * The check-in is read within the caller's delete ceiling, under the
   * event's row lock as a share and its own row's lock, before anything of
   * the date's state, so a
   * caller who may not undo it gets 403 and never a 400 that tells them the
   * date has ended (#677). One outside the ceiling answers 403 when it is one
   * of this date's, and 404 when it isn't. The date is then judged under the
   * same share, which a host's end and reopen and a cancel each wait on, at
   * the time the request began, as `readLiveClock` sets out. The check-in's
   * row is locked before it is read, as the delete would lock it, so the row
   * read is the row deleted: the answer and the audit log's entry carry what
   * was deleted, even when the account that made the check-in is deleted
   * meanwhile, which empties `checkedInById`. A second undo of the same
   * check-in waits on that lock, then finds no check-in and answers 404, as
   * one arriving second would (#1064). The delete still repeats the ceiling.
   */
  async undoCheckIn(eventId: string, occurrenceId: string, checkInId: string): Promise<CheckInView> {
    const initiatedAt = new Date();
    // A missing event answers 404 with its own message, as the list does.
    await assertEventExists(this.db, eventId);
    let undone: CheckInView;

    try {
      undone = await this.db.$transaction(async (tx) => {
        await shareLiveEvent(tx, eventId);
        await tx.$queryRaw(Prisma.sql`SELECT id FROM event_check_ins WHERE id = ${checkInId} FOR UPDATE`);

        // eslint-disable-next-line no-restricted-syntax -- single-row read and delete by id, not a collection read
        const ceiling = this.abilityService.getCurrentResourceConditions(ResourceType.EventCheckIn, Action.delete);
        const ofDate = { id: checkInId, occurrenceId, occurrence: { is: { eventId } } };

        const existing = await readWithinCeiling(
          {
            withinCeiling: () => tx.eventCheckIn.findUnique({ where: { ...ofDate, AND: ceiling } }),
            present: () => tx.eventCheckIn.findUnique({ where: ofDate, select: { id: true } }),
          },
          checkInNotFound,
          'common.forbidden.remove',
        );

        // The check-in is one of this date's, and the share keeps the date
        // from being removed, so the date is there to read.
        const date = await tx.eventOccurrence.findUnique({
          where: { id: occurrenceId, eventId },
          select: LIVE_STATE_DATE_SELECT,
        });
        assert(date, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));
        assertDateNotEnded(date, await readLiveClock(tx, initiatedAt));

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

/** What a check-in reads of its date under the event's lock: its event, which the check-in's attendee must be of, its label, for the open it may cause, and its live state. */
const DATE_UNDER_LOCK_SELECT = {
  id: true,
  eventId: true,
  label: true,
  ...LIVE_STATE_DATE_SELECT,
} as const satisfies Prisma.EventOccurrenceSelect;

type DateUnderLock = Prisma.EventOccurrenceGetPayload<{ select: typeof DATE_UNDER_LOCK_SELECT }>;

/** The attendee's row as {@link EventCheckInService.checkIn} reads it, within the date's event. */
type CheckInTarget = Pick<EventAttendee, 'id' | 'eventId' | 'userId' | 'status' | 'removedAt'>;

/** What a check-in reads again of its attendee, under the row's share. */
type AttendeeUnderLock = Pick<EventAttendee, 'status' | 'removedAt'>;

/**
 * Takes the attendee's row `FOR SHARE`, after the event's share, and reads it
 * again under it (#1748). An RSVP and a removal each take the event's share,
 * then update this row, so they take the two in the same order as a check-in,
 * and either waits for the other. The read before the transaction was not
 * locked: a change that committed since then is seen here.
 */
async function shareAttendee(
  tx: Prisma.TransactionClient,
  attendeeId: string,
  eventId: string,
): Promise<AttendeeUnderLock> {
  const [current] = await tx.$queryRaw<AttendeeUnderLock[]>(
    Prisma.sql`SELECT status, removed_at AS "removedAt" FROM event_attendees WHERE id = ${attendeeId} AND event_id = ${eventId} FOR SHARE`,
  );
  assert(current, new NotFoundException(t('errors.attendee.not_found', { attendeeId, eventId })));

  return current;
}

/**
 * The attendee's own refusals (#1748): a removed attendee is checked in by
 * nobody. The RSVP is the event-wide one until each date has its own (#680),
 * and it stops only the attendee themselves: a host who sees them arrive
 * checks them in whatever they answered.
 */
function assertAttendeeTakesCheckIn(attendee: AttendeeUnderLock, by: CheckInBy): void {
  if (attendee.removedAt !== null) {
    throw checkInAttendeeRemoved();
  }

  if (by === 'self' && attendee.status === EventParticipationStatus.NotAttending) {
    throw checkInNotAttending(attendee.status);
  }
}

/** A check-in's own columns, as the audit log keeps them: without the attendee it is served with. */
function snapshotOf(checkIn: EventCheckIn): EventCheckIn {
  const { id, occurrenceId, attendeeId, checkedInAt, checkedInById } = checkIn;

  return { id, occurrenceId, attendeeId, checkedInAt, checkedInById };
}
