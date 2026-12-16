import { OccurrenceStatus } from '@bge/database';
import type { LiveClock, LiveStateDate } from '../occurrence/live-state';
import { deriveLiveState, OccurrenceLiveState, openWindowPosition } from '../occurrence/live-state';
import { assertLiveStateNotEnded } from '../occurrence/live/assert-date-not-ended';
import { occurrenceNotConfirmed } from '../occurrence/live/live-refusals';
import type { CheckInBy } from './check-in-refusals';
import { checkInNotOpenYet, checkInTooLate } from './check-in-refusals';
import { SELF_CHECK_IN_HOURS_BEFORE_START } from './constants';

const HOUR_MS = 60 * 60 * 1000;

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
 * check-in, and for an attendee checking themselves in, from
 * {@link SELF_CHECK_IN_HOURS_BEFORE_START} hours before the start, so one
 * early arrival can't start the night half a day ahead. A date with no start
 * has nothing to count back from, so it takes a host's check-in at any time
 * and an attendee's own only once it is live. Outside those times the refusal
 * is a check-in's own, too early or too late, never the open's.
 */
export function assertDateTakesCheckIn(date: LiveStateDate, clock: LiveClock, by: CheckInBy): void {
  const { liveState } = deriveLiveState(date, clock);
  assertLiveStateNotEnded(date, liveState);

  if (date.status !== OccurrenceStatus.Confirmed) {
    throw occurrenceNotConfirmed(date.status);
  }

  if (liveState === OccurrenceLiveState.Live) {
    return;
  }

  const window = openWindowPosition(date, clock.now);

  if (window.position === 'Passed') {
    throw checkInTooLate(window.closesAt);
  }

  if (by === 'host') {
    if (window.position === 'TooEarly') {
      throw checkInNotOpenYet(window.opensAt, by);
    }

    return;
  }

  const opensAt =
    date.startDate === null ? null : new Date(date.startDate.getTime() - SELF_CHECK_IN_HOURS_BEFORE_START * HOUR_MS);

  if (opensAt === null || clock.now.getTime() < opensAt.getTime()) {
    throw checkInNotOpenYet(opensAt, by);
  }
}
