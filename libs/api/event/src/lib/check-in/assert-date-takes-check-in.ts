import type { LiveClock, LiveStateDate, WindowHours } from '../occurrence/live-state';
import { deriveLiveState, OccurrenceLiveState, OPEN_WINDOW_HOURS, openWindowPosition } from '../occurrence/live-state';
import { assertLiveStateNotEnded } from '../occurrence/live/assert-date-not-ended';
import { assertConfirmed } from '../occurrence/live/live-refusals';
import type { CheckInBy } from './check-in-refusals';
import { checkInNotOpenYet, checkInTooLate } from './check-in-refusals';

/**
 * Refuses a check-in the date doesn't take right now (#1748), worked out on
 * `clock` as every read of the date's live state is.
 *
 * An ended date takes none, and that is judged first: a date cancelled while
 * it was live ended with its cancel, so its caller is told it has ended, in
 * the words for a cancelled date, where "it can't go live" would be wrong of
 * a date that did. Then only a Confirmed date takes one, which is what a date
 * cancelled before anyone opened it answers. A live date takes every
 * check-in.
 *
 * The first check-in to a date nobody has opened makes it live, so it is held
 * to when a date may go live: inside the date's opening window for a host's
 * check-in, and for an attendee checking themselves in, inside the same
 * window narrowed to start `clock.selfCheckInHoursBeforeStart` hours before
 * the start, the server's setting, so one early arrival can't start the night
 * half a day ahead. A date with no start has nothing to count back from, so it
 * takes a host's check-in at any time and an attendee's own only once it is
 * live. Outside those times the refusal is a check-in's own, too early or too
 * late, never the open's.
 *
 * The date is judged as it stood at `clock.now`. Check-ins share the event's
 * lock, so another first check-in can open the date after this one read its
 * clock and before it read the date. That open is later than this check-in,
 * so the check-in is judged as one to a date nobody has opened.
 */
export function assertDateTakesCheckIn(date: LiveStateDate, clock: LiveClock, by: CheckInBy): void {
  const { liveState } = deriveLiveState(openedBy(date, clock.now), clock);
  assertLiveStateNotEnded(date, liveState);

  assertConfirmed(date);

  if (liveState === OccurrenceLiveState.Live) {
    return;
  }

  // The window counts back from the start, and a date with no start has
  // none, so it would never hold an attendee back.
  if (by === 'self' && date.startDate === null) {
    throw checkInNotOpenYet(null, by, clock.selfCheckInHoursBeforeStart);
  }

  const hours: WindowHours =
    by === 'host'
      ? OPEN_WINDOW_HOURS
      : { beforeStart: clock.selfCheckInHoursBeforeStart, afterEnd: OPEN_WINDOW_HOURS.afterEnd };
  const window = openWindowPosition(date, clock.now, hours);

  if (window.position === 'Passed') {
    throw checkInTooLate(window.closesAt);
  }

  if (window.position === 'TooEarly') {
    throw checkInNotOpenYet(window.opensAt, by, hours.beforeStart);
  }
}

/** `date` as it stood at `now`: an open stamped later than `now` hadn't happened yet (#1748). */
function openedBy(date: LiveStateDate, now: Date): LiveStateDate {
  return date.openedAt !== null && date.openedAt.getTime() > now.getTime() ? { ...date, openedAt: null } : date;
}
