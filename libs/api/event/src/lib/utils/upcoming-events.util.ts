import type { DatabaseService } from '@bge/database';
import { liveEventWhere, OccurrenceStatus, Prisma } from '@bge/database';
import type { PaginatedRows } from '@bge/shared';
import type { LiveClock } from '../occurrence/live-state';
import { liveDateWhere, readLiveClock } from '../occurrence/live-state';
import { dateNotPassedWhere } from './date-end.util';
import type { EventListRow, OwnAttendeeWhere, ReadChatStandings } from './event-attendance.util';
import { readEventAttendance, withEventAttendance } from './event-attendance.util';
import type { ListPartsWhere } from './list-row-parts.util';
import { withListRowParts } from './list-row-parts.util';

/**
 * A date that hasn't ended at the clock's `now`: Confirmed, and either not
 * passed by {@link dateNotPassedWhere} or live by {@link liveDateWhere}. These
 * are the query forms of the rules `deriveEventStatus` shares, so an event
 * with such a date reads Scheduled or Ongoing (#962, #1005). A date that is
 * live past its scheduled end keeps its event on every upcoming list until it
 * ends, as it keeps the event Ongoing (#1747).
 */
export function upcomingDateWhere(clock: LiveClock): Prisma.EventOccurrenceWhereInput {
  return {
    status: OccurrenceStatus.Confirmed,
    OR: [dateNotPassedWhere(clock.now), liveDateWhere(clock)],
  };
}

/**
 * An event that can still take place: live, not cancelled, not archived. It is
 * `upcomingEventWhere` without the date test, for a read whose rows are
 * already dates that haven't ended (#962). Live is `liveEventWhere`, so a
 * deleted household's events leave browse and the household's list (#992).
 */
function standingEventWhere(): Prisma.EventWhereInput {
  return { ...liveEventWhere(), cancelledAt: null, archivedAt: null };
}

/**
 * An upcoming event at the clock's `now`: live, not cancelled, not archived, with a date
 * that hasn't ended. An event with no date, a poll still choosing one, is left
 * out (#962).
 */
export function upcomingEventWhere(clock: LiveClock): Prisma.EventWhereInput {
  return { ...standingEventWhere(), occurrences: { some: upcomingDateWhere(clock) } };
}

/**
 * One page of upcoming events, soonest first: ordered by the start of each
 * event's earliest date that hasn't ended, then by id (#962). A multi-day
 * event whose first day is past sorts by the day still ahead. Each row is a
 * `GET /events` row: the event, the dates and policy the actor may read, each
 * under its own ceiling from `partsWhere` (#1026), and the status every date
 * gives it.
 *
 * `where` is the read's composed clause: which events, its scope limited by
 * the ceiling. The helper adds when, `upcomingEventWhere(clock)`, to the page
 * and the count alike, so they describe one population whatever `where` a list
 * hands over, and every row reads Scheduled or Ongoing at the `now` its status
 * is worked out at.
 *
 * Prisma can't order events by an aggregate of only some of their dates, so
 * the page's ids come from a `groupBy` over the dates that haven't ended,
 * narrowed to the events `where` matches. Each of those dates already gives
 * its event a date that hasn't ended, so the `groupBy` tests its event with
 * `standingEventWhere` rather than repeat that test for every row. A deny-all ceiling nested under
 * `event: { is }` there is still enforced: the CASL extension inspects every
 * operation's `args.where`, `groupBy` included, and hoists it. The ceiling must
 * never sit in an `include` or `select` filter, which the extension doesn't
 * inspect.
 *
 * Each row also says how the acting user attends, from `readEventAttendance` under
 * the `ownAttendeeWhere` the list hands over, which is `null` for an actor with
 * no user (#867). `readChatStandings` gives each attended row the acting user's
 * standing in its event chat (#1550).
 *
 * Each date carries its live state, and every row is worked out on one clock
 * at `now` (#1747). A live date makes its event Ongoing, so a row still reads
 * Scheduled or Ongoing.
 *
 * The ids, the count, the rows, the attendance, the chat standings and the
 * clock's setting come from one REPEATABLE READ transaction, so `total`
 * describes the page served (#372).
 *
 * Shared with each list of upcoming events, not with their scopes: browsing
 * (#962), a household's events (#506) and the public events (#820) each pass
 * their own `where`.
 */
export async function pageUpcomingEvents(
  db: DatabaseService,
  where: Prisma.EventWhereInput,
  page: { skip: number; take: number },
  now: Date,
  ownAttendeeWhere: OwnAttendeeWhere | null,
  partsWhere: ListPartsWhere,
  readChatStandings: ReadChatStandings,
): Promise<PaginatedRows<EventListRow>> {
  const standing: Prisma.EventWhereInput = { AND: [standingEventWhere(), where] };

  return db.$transaction(
    async (tx) => {
      // Read first: which dates are live, so upcoming, depends on its hours (#1747).
      const clock = await readLiveClock(tx, now);
      const upcoming: Prisma.EventWhereInput = { AND: [upcomingEventWhere(clock), where] };

      const groups = await tx.eventOccurrence.groupBy({
        by: ['eventId'],
        where: { ...upcomingDateWhere(clock), event: { is: standing } },
        _min: { startDate: true },
        orderBy: [{ _min: { startDate: 'asc' } }, { eventId: 'asc' }],
        skip: page.skip,
        take: page.take,
      });

      const total = await tx.event.count({ where: upcoming });
      const ids = groups.map(({ eventId }) => eventId);

      if (ids.length === 0) {
        return { rows: [], total };
      }

      const events = await tx.event.findMany({ where: { id: { in: ids } } });

      // The snapshot holds every id the page named, so each one finds its row.
      const byId = new Map(events.map((event) => [event.id, event]));
      const ordered = ids.flatMap((id) => {
        const event = byId.get(id);
        return event ? [event] : [];
      });
      const rows = await withListRowParts(tx, ordered, partsWhere, clock);

      const attendance = await readEventAttendance(tx, ids, ownAttendeeWhere, readChatStandings);

      return { rows: withEventAttendance(rows, attendance), total };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
