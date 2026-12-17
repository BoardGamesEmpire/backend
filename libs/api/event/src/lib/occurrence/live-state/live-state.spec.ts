import { OccurrenceStatus } from '@bge/database';
import type { LiveClock } from './live-clock';
import type { LiveStateDate } from './live-state';
import {
  deriveLiveState,
  liveDateWhere,
  OccurrenceLiveState,
  OPEN_WINDOW_HOURS,
  openWindow,
  openWindowPosition,
  withLiveState,
} from './live-state';

const NOW = new Date('2026-12-12T20:00:00.000Z');
const CLOCK: LiveClock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now: NOW };

function date(overrides: Partial<LiveStateDate> = {}): LiveStateDate {
  return {
    cancelledAt: null,
    endDate: null,
    endedAt: null,
    openedAt: null,
    reopenedAt: null,
    startDate: null,
    status: OccurrenceStatus.Confirmed,
    ...overrides,
  };
}

describe('deriveLiveState (#1747)', () => {
  it('reads a date that never went live as not open, with no end, whatever its status (#1747)', () => {
    for (const status of Object.values(OccurrenceStatus)) {
      expect(deriveLiveState(date({ status }), CLOCK)).toEqual({
        endsAt: null,
        liveState: OccurrenceLiveState.NotOpen,
      });
    }
  });

  it('ends a game night the auto-end hours after it went live when that is later than its scheduled end (#1747)', () => {
    const row = date({
      endDate: new Date('2026-12-12T23:00:00.000Z'),
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-13T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('keeps a long convention day live until its scheduled end when that is later than the auto-end hours after it went live (#1747)', () => {
    const row = date({
      endDate: new Date('2026-12-13T02:00:00.000Z'),
      openedAt: new Date('2026-12-12T09:00:00.000Z'),
      startDate: new Date('2026-12-12T08:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-13T02:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('ends a date with a start and no end the auto-end hours after it went live, so opening it after its start does not read as already ended (#1747)', () => {
    const row = date({
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
      startDate: new Date('2026-12-12T18:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-13T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('counts the auto-end hours from the open, not the start, so a date with no end that a host opened 12 hours early ends at its start (#1747)', () => {
    // Opened 12 hours early, the earliest a host may open it.
    const row = date({
      openedAt: new Date('2026-12-12T07:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-12T19:00:00.000Z'),
      liveState: OccurrenceLiveState.Ended,
    });
  });

  it('keeps a date with no end that a host opened early live until its start, when that is later than the auto-end hours after it went live (#1747)', () => {
    const row = date({
      openedAt: new Date('2026-12-12T07:00:00.000Z'),
      startDate: new Date('2026-12-12T21:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-12T21:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('ends a date with no start the auto-end hours after it went live (#1747)', () => {
    const row = date({ openedAt: new Date('2026-12-12T19:00:00.000Z') });

    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-13T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('reads a date a host ended as ended at the time they ended it, even before its scheduled end (#1747)', () => {
    const endedAt = new Date('2026-12-12T19:30:00.000Z');
    const row = date({
      endDate: new Date('2026-12-12T23:00:00.000Z'),
      endedAt,
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    });

    expect(deriveLiveState(row, CLOCK)).toEqual({ endsAt: endedAt, liveState: OccurrenceLiveState.Ended });
  });

  it('ends a reopened date the auto-end hours after the reopening, even when its scheduled end is later (#1747)', () => {
    // A reopening clears endedAt, and the automatic end counts from reopenedAt alone.
    const row = date({
      endDate: new Date('2026-12-13T12:00:00.000Z'),
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
      reopenedAt: new Date('2026-12-12T21:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    });

    expect(deriveLiveState(row, { ...CLOCK, now: new Date('2026-12-12T22:00:00.000Z') })).toEqual({
      endsAt: new Date('2026-12-13T09:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('reads a live date as ended on the next read once an admin lowers the auto-end hours below the time since it went live (#1747)', () => {
    const row = date({
      endDate: new Date('2026-12-12T18:30:00.000Z'),
      openedAt: new Date('2026-12-12T18:00:00.000Z'),
      startDate: new Date('2026-12-12T17:00:00.000Z'),
    });

    expect(deriveLiveState(row, { ...CLOCK, autoEndHours: 1 })).toEqual({
      endsAt: new Date('2026-12-12T19:00:00.000Z'),
      liveState: OccurrenceLiveState.Ended,
    });
  });

  it('reads a date as ended at the moment its end arrives, not one moment later (#1747)', () => {
    const row = date({ openedAt: new Date('2026-12-12T08:00:00.000Z') });

    expect(deriveLiveState(row, CLOCK)).toEqual({ endsAt: NOW, liveState: OccurrenceLiveState.Ended });
  });

  it('reads a live date that is then cancelled as ended at its cancellation, so its recap stays readable (#1747)', () => {
    const cancelledAt = new Date('2026-12-12T19:45:00.000Z');
    const live = {
      endDate: new Date('2026-12-12T23:00:00.000Z'),
      openedAt: new Date('2026-12-12T19:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    };

    expect(deriveLiveState(date({ ...live, cancelledAt, status: OccurrenceStatus.Cancelled }), CLOCK)).toEqual({
      endsAt: cancelledAt,
      liveState: OccurrenceLiveState.Ended,
    });

    // This pins the rule only: a Confirmed row with no cancellation reads from its
    // times again. No path makes a Cancelled date Confirmed again today, since an
    // event's reopen leaves its dates as they are.
    expect(deriveLiveState(date(live), CLOCK)).toEqual({
      endsAt: new Date('2026-12-13T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });

  it('keeps the end of a date that ended on its own before its event was cancelled, so the cancel does not move it (#1747)', () => {
    const row = date({
      cancelledAt: new Date('2026-12-12T10:00:00.000Z'),
      endDate: new Date('2026-12-05T23:00:00.000Z'),
      openedAt: new Date('2026-12-05T19:00:00.000Z'),
      startDate: new Date('2026-12-05T19:00:00.000Z'),
      status: OccurrenceStatus.Cancelled,
    });
    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-06T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Ended,
    });
  });

  it('keeps the end of a reopened date that ran out before its event was cancelled (#1747)', () => {
    const row = date({
      cancelledAt: new Date('2026-12-12T10:00:00.000Z'),
      openedAt: new Date('2026-12-05T19:00:00.000Z'),
      reopenedAt: new Date('2026-12-06T08:00:00.000Z'),
      startDate: new Date('2026-12-05T19:00:00.000Z'),
      status: OccurrenceStatus.Cancelled,
    });
    expect(deriveLiveState(row, CLOCK)).toEqual({
      endsAt: new Date('2026-12-06T20:00:00.000Z'),
      liveState: OccurrenceLiveState.Ended,
    });
  });

  it('falls back to ending a live date that is no longer confirmed when it went live if it has no cancellation time, a defensive case no path reaches today (#1747)', () => {
    // Declining accepts only a Proposed date, and every cancellation stamps cancelledAt.
    const openedAt = new Date('2026-12-12T19:00:00.000Z');

    expect(deriveLiveState(date({ openedAt, status: OccurrenceStatus.Declined }), CLOCK)).toEqual({
      endsAt: openedAt,
      liveState: OccurrenceLiveState.Ended,
    });
  });
});

describe('liveDateWhere (#1747)', () => {
  // deriveLiveState's query form: an upcoming list keeps an event whose date
  // is live past its scheduled end, as its status reads Ongoing (#1747).
  it('matches a Confirmed date that went live, was not ended, and whose automatic end is still ahead (#1747)', () => {
    const hoursAgo = new Date('2026-12-12T08:00:00.000Z');
    expect(liveDateWhere(CLOCK)).toEqual({
      status: OccurrenceStatus.Confirmed,
      openedAt: { not: null },
      endedAt: null,
      OR: [
        { reopenedAt: { gt: hoursAgo } },
        {
          reopenedAt: null,
          OR: [
            { openedAt: { gt: hoursAgo } },
            { startDate: { not: null }, OR: [{ startDate: { gt: NOW } }, { endDate: { gt: NOW } }] },
          ],
        },
      ],
    });
  });
});

describe('withLiveState (#1747)', () => {
  it('adds the live state and end to the date and keeps its other fields (#1747)', () => {
    const row = { ...date({ openedAt: new Date('2026-12-12T19:00:00.000Z') }), id: 'occurrence-1' };

    expect(withLiveState(row, CLOCK)).toEqual({
      ...row,
      endsAt: new Date('2026-12-13T07:00:00.000Z'),
      liveState: OccurrenceLiveState.Live,
    });
  });
});

describe('openWindow (#1747)', () => {
  it('lets a host open a date from 12 hours before its start until 12 hours after its scheduled end (#1747)', () => {
    const window = openWindow({
      endDate: new Date('2026-12-12T23:00:00.000Z'),
      startDate: new Date('2026-12-12T19:00:00.000Z'),
    });

    expect(window).toEqual({
      closesAt: new Date('2026-12-13T11:00:00.000Z'),
      opensAt: new Date('2026-12-12T07:00:00.000Z'),
    });
  });

  it('closes the window 12 hours after the start of a date with a start and no end (#1747)', () => {
    expect(openWindow({ endDate: null, startDate: new Date('2026-12-12T19:00:00.000Z') })).toEqual({
      closesAt: new Date('2026-12-13T07:00:00.000Z'),
      opensAt: new Date('2026-12-12T07:00:00.000Z'),
    });
  });

  it('leaves the window unbounded for a date with no start (#1747)', () => {
    expect(openWindow({ endDate: null, startDate: null })).toEqual({ closesAt: null, opensAt: null });
  });
});

describe('openWindowPosition (#1747)', () => {
  const scheduled = {
    endDate: new Date('2026-12-12T23:00:00.000Z'),
    startDate: new Date('2026-12-12T19:00:00.000Z'),
  };
  const opensAt = new Date('2026-12-12T07:00:00.000Z');
  const closesAt = new Date('2026-12-13T11:00:00.000Z');

  it('is too early until the window opens, and says when it does (#1747)', () => {
    expect(openWindowPosition(scheduled, new Date(opensAt.getTime() - 1))).toEqual({ position: 'TooEarly', opensAt });
  });

  it('is open from the moment the window opens (#1747)', () => {
    expect(openWindowPosition(scheduled, opensAt)).toEqual({ position: 'Open' });
  });

  it('has passed from the moment the window closes, since the window excludes its close, and says when it closed (#1747)', () => {
    expect(openWindowPosition(scheduled, new Date(closesAt.getTime() - 1))).toEqual({ position: 'Open' });
    expect(openWindowPosition(scheduled, closesAt)).toEqual({ position: 'Passed', closesAt });
  });

  it('is always open for a date with no start (#1747)', () => {
    const unscheduled = { endDate: null, startDate: null };
    expect(openWindowPosition(unscheduled, new Date('2000-01-01T00:00:00.000Z'))).toEqual({ position: 'Open' });
    expect(openWindowPosition(unscheduled, new Date('2100-01-01T00:00:00.000Z'))).toEqual({ position: 'Open' });
  });
});

// An attendee's own first check-in is held to a narrower window than a
// host's open: it starts the setting's hours before the start, and closes
// with the host's (#1748). The same function answers both, so every refusal
// agrees on the edges.
describe('openWindow and openWindowPosition with hours of their own (#1748)', () => {
  const scheduled = {
    endDate: new Date('2026-12-12T23:00:00.000Z'),
    startDate: new Date('2026-12-12T19:00:00.000Z'),
  };
  const hours = { beforeStart: 2, afterEnd: 12 };
  const opensAt = new Date('2026-12-12T17:00:00.000Z');
  const closesAt = new Date('2026-12-13T11:00:00.000Z');

  it('counts the bounds from the hours passed in (#1748)', () => {
    expect(openWindow(scheduled, hours)).toEqual({ closesAt, opensAt });
  });

  it('opens at its own bound and not a moment sooner, and passes at the close (#1748)', () => {
    expect(openWindowPosition(scheduled, new Date(opensAt.getTime() - 1), hours)).toEqual({
      position: 'TooEarly',
      opensAt,
    });
    expect(openWindowPosition(scheduled, opensAt, hours)).toEqual({ position: 'Open' });
    expect(openWindowPosition(scheduled, new Date(closesAt.getTime() - 1), hours)).toEqual({ position: 'Open' });
    expect(openWindowPosition(scheduled, closesAt, hours)).toEqual({ position: 'Passed', closesAt });
  });

  it('opens at the start itself for 0 hours before it (#1748)', () => {
    const atStart = { beforeStart: 0, afterEnd: 12 };

    expect(openWindowPosition(scheduled, new Date(scheduled.startDate.getTime() - 1), atStart)).toEqual({
      position: 'TooEarly',
      opensAt: scheduled.startDate,
    });
    expect(openWindowPosition(scheduled, scheduled.startDate, atStart)).toEqual({ position: 'Open' });
  });

  it('defaults to the host’s window (#1748)', () => {
    expect(openWindow(scheduled)).toEqual(openWindow(scheduled, OPEN_WINDOW_HOURS));
  });
});
