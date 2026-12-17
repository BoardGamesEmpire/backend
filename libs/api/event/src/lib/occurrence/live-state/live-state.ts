import type { EventOccurrence, Prisma } from '@bge/database';
import { OccurrenceStatus } from '@bge/database';
import type { DateWindow } from '../../utils/date-end.util';
import { dateEnd, dateNotPassedWhere } from '../../utils/date-end.util';
import type { LiveClock } from './live-clock';

const HOUR_MS = 60 * 60 * 1000;

/** Whether a date has gone live, and whether it has ended since (#1747). */
export enum OccurrenceLiveState {
  NotOpen = 'NotOpen',
  Live = 'Live',
  Ended = 'Ended',
}

/**
 * The columns {@link deriveLiveState} reads (#1747). A read that serves a date
 * selects at least these, so the state can be worked out from the row.
 */
export const LIVE_STATE_DATE_SELECT = {
  status: true,
  startDate: true,
  endDate: true,
  openedAt: true,
  endedAt: true,
  reopenedAt: true,
  cancelledAt: true,
} as const;

export type LiveStateDate = Pick<EventOccurrence, keyof typeof LIVE_STATE_DATE_SELECT>;

/** The two fields every read of a date carries, worked out and never stored (#1747). */
export type LiveFields = {
  /** When the date ends or ended. Null while it is not open. */
  endsAt: Date | null;

  liveState: OccurrenceLiveState;
};

/**
 * How long before its start and after its scheduled end a host may open a date
 * (#1747). An event has no time zone (#980), so this window stands in for "any
 * time on its day". Fixed, not a setting.
 */
export const OPEN_WINDOW_HOURS = { beforeStart: 12, afterEnd: 12 } as const;

/** How many hours before its start and after its scheduled end a window around a date runs (#1747, #1748). */
export type WindowHours = { readonly afterEnd: number; readonly beforeStart: number };

/**
 * Works out whether a date is live and when it ends (#1747), from its row and
 * the {@link LiveClock}. A date goes live at `openedAt`, stamped by a host's
 * open or the first check-in (#1748). It ends when a host ends it, when it
 * stops being Confirmed, or on its own ({@link automaticEnd}). The end is
 * worked out on every read, so a change to the setting applies to dates that
 * are live right now.
 *
 * A live date that stops being Confirmed (it is cancelled, or its event is)
 * ends at the earlier of its cancellation and the end it would have had, so a
 * cancel doesn't move the end of a date that already ended on its own, and
 * what happened at it stays readable either way.
 */
export function deriveLiveState(date: LiveStateDate, clock: LiveClock): LiveFields {
  const went = date.openedAt;
  if (went === null) {
    return { endsAt: null, liveState: OccurrenceLiveState.NotOpen };
  }

  if (date.endedAt !== null) {
    return { endsAt: date.endedAt, liveState: OccurrenceLiveState.Ended };
  }

  const automatic = automaticEnd({ ...date, openedAt: went }, clock.autoEndHours);

  if (date.status !== OccurrenceStatus.Confirmed) {
    // Every cancellation stamps cancelledAt, and declining accepts only a
    // Proposed date, so the fallback to when it went live is defensive.
    const endsAt =
      date.cancelledAt === null ? went : new Date(Math.min(date.cancelledAt.getTime(), automatic.getTime()));
    return { endsAt, liveState: OccurrenceLiveState.Ended };
  }

  return {
    endsAt: automatic,
    liveState: clock.now.getTime() < automatic.getTime() ? OccurrenceLiveState.Live : OccurrenceLiveState.Ended,
  };
}

/**
 * When a live date ends on its own (#1747). After a reopening, `autoEndHours`
 * after `reopenedAt`. Otherwise at the later of its scheduled end
 * ({@link dateEnd}) and `autoEndHours` after it went live, so a long
 * convention day stays live until it ends. A date with no end that a host
 * opened more than `autoEndHours` before its start ends at its start.
 */
function automaticEnd(
  date: Pick<LiveStateDate, 'startDate' | 'endDate' | 'reopenedAt'> & { openedAt: Date },
  autoEndHours: number,
): Date {
  const autoEndMs = autoEndHours * HOUR_MS;

  if (date.reopenedAt !== null) {
    return new Date(date.reopenedAt.getTime() + autoEndMs);
  }

  return new Date(Math.max(dateEnd(date)?.getTime() ?? -Infinity, date.openedAt.getTime() + autoEndMs));
}

/**
 * {@link deriveLiveState}'s query form for a date that is Live at the clock
 * (#1747): Confirmed, opened, not ended by a host, and its
 * {@link automaticEnd} still ahead. Prisma can't call the helper, so the two
 * must change together.
 *
 * The automatic end is ahead when, after a reopening, the reopening is less
 * than the auto-end hours ago; otherwise when the open is less than the hours
 * ago, or the date has not passed ({@link dateNotPassedWhere}, the query form
 * of its scheduled end being ahead).
 */
export function liveDateWhere(clock: LiveClock): Prisma.EventOccurrenceWhereInput {
  const hoursAgo = new Date(clock.now.getTime() - clock.autoEndHours * HOUR_MS);

  return {
    status: OccurrenceStatus.Confirmed,
    openedAt: { not: null },
    endedAt: null,
    OR: [
      { reopenedAt: { gt: hoursAgo } },
      {
        reopenedAt: null,
        OR: [{ openedAt: { gt: hoursAgo } }, dateNotPassedWhere(clock.now)],
      },
    ],
  };
}

/** A date with {@link deriveLiveState}'s fields added, for a read that serves it (#1747). */
export function withLiveState<T extends LiveStateDate>(date: T, clock: LiveClock): T & LiveFields {
  return { ...date, ...deriveLiveState(date, clock) };
}

/**
 * When a host may open a date (#1747): from {@link OPEN_WINDOW_HOURS} before
 * its start until the same after its scheduled end ({@link dateEnd}), as
 * `[opensAt, closesAt)`. A date with no start has no bounds, so it may be
 * opened at any time.
 *
 * `hours` narrows the window for a first check-in that makes the date live
 * on an attendee's own say: from the server's setting before the start
 * (#1748).
 */
export function openWindow(
  date: DateWindow,
  hours: WindowHours = OPEN_WINDOW_HOURS,
): { closesAt: Date | null; opensAt: Date | null } {
  const end = dateEnd(date);

  if (date.startDate === null || end === null) {
    return { closesAt: null, opensAt: null };
  }

  return {
    closesAt: new Date(end.getTime() + hours.afterEnd * HOUR_MS),
    opensAt: new Date(date.startDate.getTime() - hours.beforeStart * HOUR_MS),
  };
}

/**
 * Where a moment falls against a date's {@link openWindow} (#1747). A position
 * outside the window carries the bound it is outside of, so a refusal can say
 * when the window opens or closed.
 */
export type OpenWindowPosition =
  { opensAt: Date; position: 'TooEarly' } | { closesAt: Date; position: 'Passed' } | { position: 'Open' };

/**
 * Where `now` falls against a date's {@link openWindow} (#1747), on `hours`
 * as that takes them: before `opensAt`, inside `[opensAt, closesAt)`, or at
 * or after `closesAt`. A date with no start is always open. Callers ask this
 * rather than compare the bounds themselves, so every refusal agrees on the
 * edges.
 */
export function openWindowPosition(
  date: DateWindow,
  now: Date,
  hours: WindowHours = OPEN_WINDOW_HOURS,
): OpenWindowPosition {
  const { closesAt, opensAt } = openWindow(date, hours);

  if (opensAt !== null && now.getTime() < opensAt.getTime()) {
    return { position: 'TooEarly', opensAt };
  }

  if (closesAt !== null && now.getTime() >= closesAt.getTime()) {
    return { position: 'Passed', closesAt };
  }

  return { position: 'Open' };
}
