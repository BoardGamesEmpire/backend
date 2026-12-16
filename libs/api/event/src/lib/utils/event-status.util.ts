import type { Event, EventOccurrence } from '@bge/database';
import { EventStatus, OccurrenceStatus } from '@bge/database';
import type { LiveClock, LiveFields, LiveStateDate } from '../occurrence/live-state';
import { deriveLiveState, LIVE_STATE_DATE_SELECT, OccurrenceLiveState, withLiveState } from '../occurrence/live-state';
import { dateEnd } from './date-end.util';

/**
 * The columns of a date the event's status is worked out from: its window, and
 * what decides whether it is live (#1747).
 */
export type EventStatusDate = LiveStateDate;

/** Selects {@link EventStatusDate} from an occurrence read. */
export const EVENT_STATUS_DATE_SELECT = { ...LIVE_STATE_DATE_SELECT } as const;

/** An event as every response serves it: the row plus its worked-out status. */
export type EventWithStatus = Event & { status: EventStatus };

/**
 * The status an event response carries, worked out on read and never stored
 * (#795). The host's decisions come first: archived, then cancelled. Then a
 * date that is live puts the event on, before its scheduled start too, so a
 * host who opens the night early is running it (#1747). Otherwise the status
 * comes from the event's window, which runs from the earliest start to the
 * latest end of its Confirmed dates. Only Confirmed dates with a start count.
 * A date without an end ends when it starts, and an end before its start is
 * clamped up to the start. A date a host ended early changes nothing: the
 * window still decides.
 *
 * - Archived, then Cancelled.
 * - A live date: Ongoing.
 * - No counted date: Planning.
 * - Before the window: Scheduled.
 * - Inside it: Ongoing, between the days of a multi-day event too.
 * - After it: Completed.
 *
 * Every date is judged on the one `clock`, which says when the read happens
 * and how long a live date runs on its own.
 */
export function deriveEventStatus(
  event: Pick<Event, 'cancelledAt' | 'archivedAt'>,
  dates: readonly EventStatusDate[],
  clock: LiveClock,
): EventStatus {
  if (event.archivedAt !== null) {
    return EventStatus.Archived;
  }

  if (event.cancelledAt !== null) {
    return EventStatus.Cancelled;
  }

  if (dates.some((date) => deriveLiveState(date, clock).liveState === OccurrenceLiveState.Live)) {
    return EventStatus.Ongoing;
  }

  let earliestStart: number | null = null;
  let latestEnd: number | null = null;

  for (const { status, startDate, endDate } of dates) {
    if (status !== OccurrenceStatus.Confirmed || startDate === null) {
      continue;
    }

    const start = startDate.getTime();
    const end = dateEnd({ startDate, endDate }).getTime();

    earliestStart = earliestStart === null ? start : Math.min(earliestStart, start);
    latestEnd = latestEnd === null ? end : Math.max(latestEnd, end);
  }

  if (earliestStart === null || latestEnd === null) {
    return EventStatus.Planning;
  }

  const at = clock.now.getTime();

  if (at < earliestStart) {
    return EventStatus.Scheduled;
  }

  return at < latestEnd ? EventStatus.Ongoing : EventStatus.Completed;
}

/** `event` with its {@link deriveEventStatus status} added, worked out on `clock`. */
export function withEventStatus<T extends Pick<Event, 'cancelledAt' | 'archivedAt'>>(
  event: T,
  dates: readonly EventStatusDate[],
  clock: LiveClock,
): T & { status: EventStatus } {
  return { ...event, status: deriveEventStatus(event, dates, clock) };
}

/**
 * `event` as a response serves it with its dates (#1747): each date it embeds
 * carrying its live state, and the event its {@link deriveEventStatus status},
 * both worked out on the one `clock`, so a live date and an Ongoing event
 * always agree. Every response that serves an event with its dates goes
 * through here.
 */
export function withStatusAndLiveDates<
  T extends Pick<Event, 'cancelledAt' | 'archivedAt'> & { occurrences: readonly EventOccurrence[] },
>(
  event: T,
  clock: LiveClock,
): Omit<T, 'occurrences'> & { occurrences: (EventOccurrence & LiveFields)[]; status: EventStatus } {
  return {
    ...event,
    occurrences: event.occurrences.map((date) => withLiveState(date, clock)),
    status: deriveEventStatus(event, event.occurrences, clock),
  };
}
