import type { DatabaseService } from '@bge/database';
import { EventParticipationStatus, EventStatus, liveEventWhere, OccurrenceStatus, Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, makeEvent, makeEventOccurrence } from '@bge/testing';
import { OCCURRENCE_ORDER } from '../constants/occurrence-order.constant';
import type { LiveClock } from '../occurrence/live-state';
import {
  DEFAULT_LIVE_DATE_AUTO_END_HOURS,
  DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
  liveDateWhere,
} from '../occurrence/live-state';
import type { OwnAttendeeWhere, ReadChatStandings } from './event-attendance.util';
import { EVENT_ATTENDANCE_SELECT } from './event-attendance.util';
import type { ListPartsWhere } from './list-row-parts.util';
import { pageUpcomingEvents, upcomingDateWhere, upcomingEventWhere } from './upcoming-events.util';

const now = new Date('2026-11-01T12:00:00Z');
const hoursFromNow = (hours: number) => new Date(now.getTime() + hours * 60 * 60 * 1000);

/** The clock a page reads when the server has no settings row: the default hours, at `now`. */
const clock: LiveClock = {
  autoEndHours: DEFAULT_LIVE_DATE_AUTO_END_HOURS,
  now,
  selfCheckInHoursBeforeStart: DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
};

/** A composed where, as a service hands it over: which events, saying nothing of when. */
const WHERE = { id: 'sentinel-where' } satisfies Prisma.EventWhereInput;

/** The acting user's own attendee rows, as a service's builder hands them over (#867). */
const OWN_WHERE = { id: 'sentinel-own-where' } satisfies Prisma.EventAttendeeWhereInput;

/** The events the helper pages: the upcoming ones among `WHERE`. */
const UPCOMING = { AND: [upcomingEventWhere(clock), WHERE] };

/** The events a date that hasn't ended may belong to: those among `WHERE` that can still take place. */
const STANDING = { AND: [{ ...liveEventWhere(), cancelledAt: null, archivedAt: null }, WHERE] };

/**
 * "Upcoming" is `deriveEventStatus`'s window, so every row the helper pages
 * reads Scheduled or Ongoing (#962).
 */
describe('upcomingDateWhere (#962)', () => {
  // A date with no end ends at its start, so `startDate > now` covers it. An
  // end before its start is clamped up to the start, which the same branch
  // covers.
  //
  // A date that is live past its scheduled end keeps its event Ongoing, so it
  // counts too, or the event would read Ongoing and be missing from the
  // lists (#1747).
  it('counts a Confirmed date with a start whose start or end is still ahead, or a date that is live (#962, #1747)', () => {
    expect(upcomingDateWhere(clock)).toEqual({
      status: OccurrenceStatus.Confirmed,
      OR: [
        { startDate: { not: null }, OR: [{ startDate: { gt: now } }, { endDate: { gt: now } }] },
        liveDateWhere(clock),
      ],
    });
  });
});

describe('upcomingEventWhere (#962)', () => {
  // An event with no date, a poll still choosing one, has no such date and is
  // left out.
  it('declares a live, uncancelled, unarchived event with such a date', () => {
    expect(upcomingEventWhere(clock)).toEqual({
      ...liveEventWhere(),
      cancelledAt: null,
      archivedAt: null,
      occurrences: { some: upcomingDateWhere(clock) },
    });
  });
});

describe('pageUpcomingEvents (#962)', () => {
  let db: MockDatabaseService;
  // Prisma's `groupBy` signature is too generic for the mock's mapped type to
  // carry, so the spec holds it as a plain mock.
  let groupBy: jest.Mock;

  let ownAttendeeWhere: jest.Mock;

  let readChatStandings: jest.MockedFunction<ReadChatStandings>;

  /** The parts' ceilings a service hands over (#1026), as sentinels. */
  const PARTS_WHERE: ListPartsWhere = {
    occurrences: () => ({ id: 'sentinel-occurrences' }),
    policies: () => ({ id: 'sentinel-policies' }),
  };

  const page = (builder: OwnAttendeeWhere | null = ownAttendeeWhere) =>
    pageUpcomingEvents(
      db as unknown as DatabaseService,
      WHERE,
      { skip: 25, take: 25 },
      now,
      builder,
      PARTS_WHERE,
      readChatStandings,
    );

  beforeEach(() => {
    db = createMockDatabaseService();
    db.$transaction.mockImplementation((cb) => cb(db));
    groupBy = db.eventOccurrence.groupBy as unknown as jest.Mock;
    groupBy.mockResolvedValue([]);
    db.event.count.mockResolvedValue(0);
    db.event.findMany.mockResolvedValue([]);
    db.eventOccurrence.findMany.mockResolvedValue([]);
    db.eventPolicy.findMany.mockResolvedValue([]);
    db.eventAttendee.findMany.mockResolvedValue([]);
    ownAttendeeWhere = jest.fn().mockReturnValue(OWN_WHERE);
    readChatStandings = jest
      .fn<ReturnType<ReadChatStandings>, Parameters<ReadChatStandings>>()
      .mockResolvedValue(new Map());
  });

  // Prisma can't order events by an aggregate of only some of their dates, so
  // the page is cut from the dates instead. The dates that have ended are left
  // out of the aggregate: a multi-day event whose first day is past sorts by
  // the day still ahead. Each date read is one that hasn't ended, so its event
  // isn't asked for such a date again.
  it("orders the page by each event's soonest date that hasn't ended, then id", async () => {
    await page();

    expect(groupBy).toHaveBeenCalledWith({
      by: ['eventId'],
      where: { ...upcomingDateWhere(clock), event: { is: STANDING } },
      _min: { startDate: true },
      orderBy: [{ _min: { startDate: 'asc' } }, { eventId: 'asc' }],
      skip: 25,
      take: 25,
    });
  });

  // The helper says "upcoming" itself, for the page and the count alike, so
  // they describe one population whatever `where` a list hands over.
  it('counts only the upcoming events among the where it is given', async () => {
    await page();

    expect(db.event.count).toHaveBeenCalledWith({ where: UPCOMING });
  });

  // A household delete stamps only the household, so the event's own
  // `deletedAt` stays null and only the shared liveness clause leaves it out,
  // on browse and on the household's list alike.
  it('leaves out an event whose household is deleted (#992)', async () => {
    await page();

    expect(db.event.count).toHaveBeenCalledWith({
      where: { AND: [expect.objectContaining(liveEventWhere()), WHERE] },
    });
    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...upcomingDateWhere(clock),
          event: { is: { AND: [expect.objectContaining(liveEventWhere()), WHERE] } },
        },
      }),
    );
  });

  // The parts are read apart, each under its own ceiling (#1026); the row
  // read takes the event alone.
  it('reads the rows by id alone, takes their parts under the ceilings, and serves them in page order', async () => {
    groupBy.mockResolvedValue([{ eventId: 'b' }, { eventId: 'a' }]);
    db.event.findMany.mockResolvedValue([makeEvent({ id: 'a' }), makeEvent({ id: 'b' })] as never);
    // Both date reads, the served one and the status one, see the same dates here.
    db.eventOccurrence.findMany.mockResolvedValue([
      makeEventOccurrence({ eventId: 'a', startDate: hoursFromNow(2), endDate: null }),
      makeEventOccurrence({ eventId: 'b', startDate: hoursFromNow(-1), endDate: hoursFromNow(1) }),
    ] as never);

    const { rows } = await page();

    expect(db.event.findMany).toHaveBeenCalledWith({ where: { id: { in: ['b', 'a'] } } });
    expect(db.eventOccurrence.findMany).toHaveBeenCalledWith({
      where: PARTS_WHERE.occurrences(['b', 'a']),
      orderBy: OCCURRENCE_ORDER,
    });
    expect(db.eventPolicy.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: PARTS_WHERE.policies(['b', 'a']) }),
    );
    expect(rows.map(({ id, status, policy }) => ({ id, status, policy }))).toEqual([
      { id: 'b', status: EventStatus.Ongoing, policy: null },
      { id: 'a', status: EventStatus.Scheduled, policy: null },
    ]);
  });

  // Each date a row embeds carries its live state, worked out at `now` with
  // the auto-end hours read on the page's transaction, and a date opened
  // ahead of its start puts its event on (#1747).
  it("serves each row's dates with their live state, on the page's clock (#1747)", async () => {
    const opened = makeEventOccurrence({
      eventId: 'a',
      startDate: hoursFromNow(1),
      endDate: hoursFromNow(3),
      openedAt: hoursFromNow(-1),
    });
    groupBy.mockResolvedValue([{ eventId: 'a' }]);
    db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6 } as never);
    db.event.findMany.mockResolvedValue([makeEvent({ id: 'a' })] as never);
    db.eventOccurrence.findMany.mockResolvedValue([opened] as never);

    const { rows } = await page();

    expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
      select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
    });
    // The hours count from the open, not the start (#1747).
    expect(rows[0].occurrences).toEqual([{ ...opened, liveState: 'Live', endsAt: hoursFromNow(5) }]);
    expect(rows[0].status).toBe(EventStatus.Ongoing);
  });

  // Which dates are live depends on the setting's hours, so the page and the
  // count are cut on the clock read on the page's transaction (#1747).
  it("cuts the page and the count with the live dates on the page's clock (#1747)", async () => {
    db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 6, selfCheckInHoursBeforeStart: 2 } as never);
    const sixHours: LiveClock = { autoEndHours: 6, now, selfCheckInHoursBeforeStart: 2 };

    await page();

    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...upcomingDateWhere(sixHours), event: { is: STANDING } } }),
    );
    expect(db.event.count).toHaveBeenCalledWith({ where: { AND: [upcomingEventWhere(sixHours), WHERE] } });
  });

  it('reads no rows and no attendance for an empty page, and still counts', async () => {
    db.event.count.mockResolvedValue(7);

    await expect(page()).resolves.toEqual({ rows: [], total: 7 });
    expect(db.event.findMany).not.toHaveBeenCalled();
    expect(ownAttendeeWhere).not.toHaveBeenCalled();
    expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
  });

  /**
   * #867. Every list of upcoming events says how the acting user attends each row,
   * through one read on the page's own snapshot.
   */
  describe("the acting user's attendance (#867)", () => {
    const pageOfTwo = () => {
      groupBy.mockResolvedValue([{ eventId: 'b' }, { eventId: 'a' }]);
      db.event.findMany.mockResolvedValue([makeEvent({ id: 'a' }), makeEvent({ id: 'b' })] as never);
    };

    it("builds the where from the page's ids in page order, and reads on the page's transaction", async () => {
      pageOfTwo();
      const tx = createMockDatabaseService();
      tx.eventOccurrence.groupBy = groupBy as never;
      tx.event.count.mockResolvedValue(2);
      tx.event.findMany = db.event.findMany;
      tx.eventOccurrence.findMany.mockResolvedValue([]);
      tx.eventPolicy.findMany.mockResolvedValue([]);
      tx.eventAttendee.findMany.mockResolvedValue([]);
      db.$transaction.mockImplementation((cb) => cb(tx));

      await page();

      expect(ownAttendeeWhere).toHaveBeenCalledWith(['b', 'a']);
      expect(tx.eventAttendee.findMany).toHaveBeenCalledWith({ where: OWN_WHERE, select: EVENT_ATTENDANCE_SELECT });
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });

    it('gives each row its own attendance, and null where the read found none', async () => {
      pageOfTwo();
      db.eventAttendee.findMany.mockResolvedValue([
        {
          id: 'attendee-a',
          eventId: 'a',
          status: EventParticipationStatus.Invited,
          rsvpDate: null,
          role: { role: { name: 'EventParticipant' } },
        },
      ] as never);

      const { rows } = await page();

      expect(rows.map(({ id, attendance }) => ({ id, attendance }))).toEqual([
        { id: 'b', attendance: null },
        {
          id: 'a',
          attendance: {
            attendeeId: 'attendee-a',
            status: EventParticipationStatus.Invited,
            role: 'EventParticipant',
            rsvpDate: null,
            chat: null,
          },
        },
      ]);
    });

    // The count joins the page's snapshot, like the attendance it sits on.
    it("reads the chat standings on the page's transaction, for the rows with attendance (#1550)", async () => {
      pageOfTwo();
      const tx = createMockDatabaseService();
      tx.eventOccurrence.groupBy = groupBy as never;
      tx.event.count.mockResolvedValue(2);
      tx.event.findMany = db.event.findMany;
      tx.eventOccurrence.findMany.mockResolvedValue([]);
      tx.eventPolicy.findMany.mockResolvedValue([]);
      tx.eventAttendee.findMany.mockResolvedValue([
        { id: 'attendee-a', eventId: 'a', status: EventParticipationStatus.Attending, rsvpDate: null, role: null },
      ] as never);
      db.$transaction.mockImplementation((cb) => cb(tx));
      readChatStandings.mockResolvedValue(new Map([['a', { lastReadSequence: 3, unreadCount: 1, chatMutedAt: null }]]));

      const { rows } = await page();

      expect(readChatStandings).toHaveBeenCalledWith(tx, ['a']);
      expect(rows.map(({ id, attendance }) => [id, attendance?.chat])).toEqual([
        ['b', undefined],
        ['a', { lastReadSequence: 3, unreadCount: 1, chatMutedAt: null }],
      ]);
    });

    // A where on `userId: null` would match the rows of attendees with no
    // account, so an actor with no user has no read at all.
    it('makes no read for an actor with no user, and every row reads null', async () => {
      pageOfTwo();

      const { rows } = await page(null);

      expect(rows.map(({ attendance }) => attendance)).toEqual([null, null]);
      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
    });
  });

  // #372: `total` describes the page served, so an event
  // created or deleted between the statements can't set them apart.
  it('takes the ids, the count and the rows from one REPEATABLE READ transaction', async () => {
    await page();

    const [, options] = db.$transaction.mock.calls[0] as unknown as [unknown, unknown];
    expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  });
});
