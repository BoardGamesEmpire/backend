import type { LiveClock, LiveStateDate } from '../live-state';
import { deriveLiveState, OccurrenceLiveState } from '../live-state';
import { occurrenceEnded } from './live-refusals';

/**
 * Refuses a change to a date that has ended (#1747), with `OCCURRENCE_ENDED`:
 * one a host ended, one that ran out on its own, and a live one that was
 * cancelled, which says so instead of offering a reopening. The end is worked
 * out on `clock`, as every read works it out, so the guard and a read made
 * just before agree, and a lowered setting applies to a date that is live
 * right now. Every change an ended date no longer takes goes through here; a
 * host's reopening is the way back. Recording a play doesn't, since plays
 * stay allowed on an ended date (#1746).
 */
export function assertDateNotEnded(date: LiveStateDate, clock: LiveClock): void {
  assertLiveStateNotEnded(date, deriveLiveState(date, clock).liveState);
}

/**
 * {@link assertDateNotEnded} for a caller that has worked out the date's live
 * state already, so it reads one state for all its checks (#1747).
 */
export function assertLiveStateNotEnded(date: Pick<LiveStateDate, 'status'>, liveState: OccurrenceLiveState): void {
  if (liveState === OccurrenceLiveState.Ended) {
    throw occurrenceEnded(date.status);
  }
}
