import type { EventOccurrence } from '@bge/database';
import { OccurrenceStatus } from '@bge/database';
import type { DateWindow } from '../../utils/date-end.util';
import { dateEnd } from '../../utils/date-end.util';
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

/**
 * Works out whether a date is live and when it ends (#1747), from its row and
 * the {@link LiveClock}. A date goes live at `openedAt`, stamped by a host's
 * open. It ends when a host ends it, when it stops being Confirmed, or on its
 * own: after a reopening, `autoEndHours` after `reopenedAt`; otherwise at the
 * later of its scheduled end ({@link dateEnd}) and `autoEndHours` after it
 * went live, so a long convention day stays live until it ends. The end is
 * worked out on every read, so a change to the setting applies to dates that
 * are live right now.
 */
export function deriveLiveState(date: LiveStateDate, clock: LiveClock): LiveFields {
  const went = date.openedAt;

  if (went === null) {
    return { endsAt: null, liveState: OccurrenceLiveState.NotOpen };
  }

  if (date.endedAt !== null) {
    return { endsAt: date.endedAt, liveState: OccurrenceLiveState.Ended };
  }

  // A live date that is cancelled, or whose event is, reads as ended from its
  // cancellation, so what happened at it stays readable.
  if (date.status !== OccurrenceStatus.Confirmed) {
    return { endsAt: date.cancelledAt ?? went, liveState: OccurrenceLiveState.Ended };
  }

  const autoEndMs = clock.autoEndHours * HOUR_MS;
  const endsAt =
    date.reopenedAt !== null
      ? new Date(date.reopenedAt.getTime() + autoEndMs)
      : new Date(Math.max(dateEnd(date)?.getTime() ?? -Infinity, went.getTime() + autoEndMs));

  return {
    endsAt,
    liveState: clock.now.getTime() < endsAt.getTime() ? OccurrenceLiveState.Live : OccurrenceLiveState.Ended,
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
 */
export function openWindow(date: DateWindow): { closesAt: Date | null; opensAt: Date | null } {
  const end = dateEnd(date);

  if (date.startDate === null || end === null) {
    return { closesAt: null, opensAt: null };
  }

  return {
    closesAt: new Date(end.getTime() + OPEN_WINDOW_HOURS.afterEnd * HOUR_MS),
    opensAt: new Date(date.startDate.getTime() - OPEN_WINDOW_HOURS.beforeStart * HOUR_MS),
  };
}

/** Where a moment falls against a date's {@link openWindow} (#1747). */
export type OpenWindowPosition = 'TooEarly' | 'Open' | 'Passed';

/**
 * Where `now` falls against a date's {@link openWindow} (#1747): before
 * `opensAt`, inside `[opensAt, closesAt)`, or at or after `closesAt`. A date
 * with no start is always open. Callers ask this rather than compare the
 * bounds themselves, so every refusal agrees on the edges.
 */
export function openWindowPosition(date: DateWindow, now: Date): OpenWindowPosition {
  const { closesAt, opensAt } = openWindow(date);

  if (opensAt !== null && now.getTime() < opensAt.getTime()) {
    return 'TooEarly';
  }

  if (closesAt !== null && now.getTime() >= closesAt.getTime()) {
    return 'Passed';
  }

  return 'Open';
}
