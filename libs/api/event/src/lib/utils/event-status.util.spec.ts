import { EventStatus, OccurrenceStatus } from '@bge/database';
import { makeEventOccurrence } from '@bge/testing';
import type { LiveClock } from '../occurrence/live-state';
import type { EventStatusDate } from './event-status.util';
import { deriveEventStatus, withEventStatus, withStatusAndLiveDates } from './event-status.util';

describe('deriveEventStatus', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const clock: LiveClock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now };
  const live = { cancelledAt: null, archivedAt: null };

  const hoursFromNow = (hours: number) => new Date(now.getTime() + hours * 60 * 60 * 1000);

  /** A date that never went live, unless `overrides` says otherwise (#1747). */
  const date = (overrides: Partial<EventStatusDate>): EventStatusDate => ({
    cancelledAt: null,
    endDate: null,
    endedAt: null,
    openedAt: null,
    reopenedAt: null,
    startDate: null,
    status: OccurrenceStatus.Confirmed,
    ...overrides,
  });

  const confirmed = (startDate: Date | null, endDate: Date | null = null): EventStatusDate =>
    date({ startDate, endDate });

  it('reads Archived when archivedAt is set, ahead of a cancel (#795)', () => {
    const event = { cancelledAt: hoursFromNow(-48), archivedAt: hoursFromNow(-24) };

    expect(deriveEventStatus(event, [confirmed(hoursFromNow(24))], clock)).toBe(EventStatus.Archived);
  });

  it('reads Cancelled when cancelledAt is set, whatever the dates say (#795)', () => {
    const event = { cancelledAt: hoursFromNow(-1), archivedAt: null };

    expect(deriveEventStatus(event, [confirmed(hoursFromNow(-2), hoursFromNow(2))], clock)).toBe(EventStatus.Cancelled);
  });

  it.each<[string, EventStatusDate[]]>([
    ['no dates', []],
    ['only proposed dates', [date({ status: OccurrenceStatus.Proposed, startDate: hoursFromNow(24) })]],
    ['a confirmed date with no start', [confirmed(null)]],
    [
      'only cancelled and declined dates',
      [
        date({ status: OccurrenceStatus.Cancelled, startDate: hoursFromNow(-2), endDate: hoursFromNow(2) }),
        date({ status: OccurrenceStatus.Declined, startDate: hoursFromNow(24) }),
      ],
    ],
  ])('reads Planning with %s: no confirmed date with a start counts (#795)', (_, dates) => {
    expect(deriveEventStatus(live, dates, clock)).toBe(EventStatus.Planning);
  });

  it('reads Scheduled before its earliest confirmed start (#795)', () => {
    expect(deriveEventStatus(live, [confirmed(hoursFromNow(1), hoursFromNow(4))], clock)).toBe(EventStatus.Scheduled);
  });

  it('reads Ongoing between its start and its end (#795)', () => {
    expect(deriveEventStatus(live, [confirmed(hoursFromNow(-1), hoursFromNow(1))], clock)).toBe(EventStatus.Ongoing);
  });

  // A multi-day event spans its days: between day 1's end and day 2's start it
  // is still on, not Scheduled again.
  it('stays Ongoing between the days of a multi-day event (#795)', () => {
    const dates = [confirmed(hoursFromNow(-30), hoursFromNow(-24)), confirmed(hoursFromNow(18), hoursFromNow(24))];

    expect(deriveEventStatus(live, dates, clock)).toBe(EventStatus.Ongoing);
  });

  it('reads Completed once every confirmed date has ended (#795)', () => {
    const dates = [confirmed(hoursFromNow(-30), hoursFromNow(-24)), confirmed(hoursFromNow(-6), hoursFromNow(-2))];

    expect(deriveEventStatus(live, dates, clock)).toBe(EventStatus.Completed);
  });

  // A date with no end ends when it starts, so the moment it starts it is over.
  it('reads Completed for a lone date with no end that starts now (#795)', () => {
    expect(deriveEventStatus(live, [confirmed(now)], clock)).toBe(EventStatus.Completed);
  });

  // An end before its start is clamped up to the start rather than trusted.
  it('reads Scheduled for a future date whose end is before its start (#795)', () => {
    expect(deriveEventStatus(live, [confirmed(hoursFromNow(4), hoursFromNow(-4))], clock)).toBe(EventStatus.Scheduled);
  });

  it('ignores a cancelled date when finding the window (#795)', () => {
    const dates = [
      confirmed(hoursFromNow(24), hoursFromNow(26)),
      date({ status: OccurrenceStatus.Cancelled, startDate: hoursFromNow(-2), endDate: hoursFromNow(2) }),
    ];

    expect(deriveEventStatus(live, dates, clock)).toBe(EventStatus.Scheduled);
  });

  // A host who opens the night half an hour early is running it: the event
  // reads as on, not as Scheduled around a live date.
  it('a live date makes its event Ongoing before its scheduled start (#1747)', () => {
    const opened = date({ startDate: hoursFromNow(1), endDate: hoursFromNow(4), openedAt: hoursFromNow(-0.5) });

    expect(deriveEventStatus(live, [opened], clock)).toBe(EventStatus.Ongoing);
  });

  // A live date that runs past its scheduled end, on the auto-end hours,
  // keeps its event on too.
  it('a live date keeps its event Ongoing past its scheduled end (#1747)', () => {
    const opened = date({ startDate: hoursFromNow(-3), endDate: hoursFromNow(-1), openedAt: hoursFromNow(-3) });

    expect(deriveEventStatus(live, [opened], clock)).toBe(EventStatus.Ongoing);
  });

  it.each<[string, { archivedAt: Date | null; cancelledAt: Date | null }, EventStatus]>([
    ['archived', { cancelledAt: null, archivedAt: hoursFromNow(-1) }, EventStatus.Archived],
    ['cancelled', { cancelledAt: hoursFromNow(-1), archivedAt: null }, EventStatus.Cancelled],
  ])('Archived and cancelled still come first: a live date leaves an %s event as it is (#1747)', (_, event, status) => {
    const opened = date({ startDate: hoursFromNow(1), endDate: hoursFromNow(4), openedAt: hoursFromNow(-0.5) });

    expect(deriveEventStatus(event, [opened], clock)).toBe(status);
  });

  // A host who ends the night early changes the date, not the event's
  // calendar: the event reads from its window as it did before it went live.
  it('A date ended early leaves the time-based status (#1747)', () => {
    const endedEarly = date({
      startDate: hoursFromNow(1),
      endDate: hoursFromNow(4),
      openedAt: hoursFromNow(-0.5),
      endedAt: hoursFromNow(-0.25),
    });

    expect(deriveEventStatus(live, [endedEarly], clock)).toBe(EventStatus.Scheduled);
  });

  // A cancelled date drops out of the calendar whether or not it ever went
  // live, so the event reads from the dates that are left.
  it('a date that went live and was then cancelled leaves the time-based status (#1747)', () => {
    const cancelledLive = date({
      status: OccurrenceStatus.Cancelled,
      startDate: hoursFromNow(1),
      endDate: hoursFromNow(4),
      openedAt: hoursFromNow(-0.5),
      cancelledAt: hoursFromNow(-0.25),
    });

    expect(deriveEventStatus(live, [cancelledLive, confirmed(hoursFromNow(24))], clock)).toBe(EventStatus.Scheduled);
  });

  // Live for 20 hours with 12 auto-end hours: it ended on its own, 8 hours ago.
  it('a date that ended on its own leaves the time-based status (#1747)', () => {
    const endedOnItsOwn = date({
      startDate: hoursFromNow(-21),
      endDate: hoursFromNow(-18),
      openedAt: hoursFromNow(-20),
    });

    expect(deriveEventStatus(live, [endedOnItsOwn], clock)).toBe(EventStatus.Completed);
  });
});

describe('withEventStatus', () => {
  it('returns the event with the status worked out from its dates, leaving its fields as they were (#795)', () => {
    const clock: LiveClock = {
      autoEndHours: 12,
      selfCheckInHoursBeforeStart: 2,
      now: new Date('2026-06-15T12:00:00.000Z'),
    };
    const event = { id: 'event-1', title: 'Game night', cancelledAt: null, archivedAt: null };

    expect(
      withEventStatus(
        event,
        [
          {
            cancelledAt: null,
            endDate: null,
            endedAt: null,
            openedAt: null,
            reopenedAt: null,
            startDate: new Date('2026-06-16T00:00:00.000Z'),
            status: OccurrenceStatus.Confirmed,
          },
        ],
        clock,
      ),
    ).toEqual({ ...event, status: EventStatus.Scheduled });
  });
});

describe('withStatusAndLiveDates', () => {
  // A read that embeds an event's dates serves each with its live state, on
  // the clock the event's status is worked out on, so the two agree (#1747).
  it('adds each embedded date its live state and the event its status, on the one clock given, leaving the event as it was (#1747)', () => {
    const now = new Date('2026-12-12T20:00:00.000Z');
    const clock: LiveClock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now };
    const opened = makeEventOccurrence({
      eventId: 'event-1',
      startDate: new Date('2026-12-12T19:00:00.000Z'),
      endDate: new Date('2026-12-12T23:00:00.000Z'),
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
    });
    const unopened = makeEventOccurrence({ eventId: 'event-1' });
    const event = {
      id: 'event-1',
      title: 'Game night',
      cancelledAt: null,
      archivedAt: null,
      occurrences: [opened, unopened],
    };

    expect(withStatusAndLiveDates(event, clock)).toEqual({
      ...event,
      occurrences: [
        { ...opened, liveState: 'Live', endsAt: new Date('2026-12-13T07:00:00.000Z') },
        { ...unopened, liveState: 'NotOpen', endsAt: null },
      ],
      status: EventStatus.Ongoing,
    });
    // Past the date's end on the same clock, the date and the event both read
    // as over.
    const later: LiveClock = { ...clock, now: new Date('2026-12-13T07:00:00.000Z') };
    expect(withStatusAndLiveDates(event, later)).toEqual(
      expect.objectContaining({
        occurrences: [
          expect.objectContaining({ liveState: 'Ended' }),
          expect.objectContaining({ liveState: 'NotOpen' }),
        ],
        status: EventStatus.Completed,
      }),
    );
  });
});
