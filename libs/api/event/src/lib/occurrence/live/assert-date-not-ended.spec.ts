import type { EventOccurrence } from '@bge/database';
import { OccurrenceStatus } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { makeEventOccurrence } from '@bge/testing';
import type { LiveClock } from '../live-state';
import { OccurrenceLiveState } from '../live-state';
import { assertDateNotEnded, assertLiveStateNotEnded } from './assert-date-not-ended';

const HOUR = 60 * 60 * 1000;
const now = new Date('2026-12-12T20:00:00.000Z');
const clock: LiveClock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now };

/** A Confirmed date that started an hour ago and runs four hours, with `overrides`. */
const date = (overrides: Partial<EventOccurrence> = {}) =>
  makeEventOccurrence({
    eventId: 'event-1',
    status: OccurrenceStatus.Confirmed,
    startDate: new Date(now.getTime() - HOUR),
    endDate: new Date(now.getTime() + 3 * HOUR),
    ...overrides,
  });

const refusalOf = (run: () => void): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }

  return undefined;
};

describe('assertDateNotEnded (#1747)', () => {
  it('lets a date nobody has opened through (#1747)', () => {
    expect(() => assertDateNotEnded(date(), clock)).not.toThrow();
  });

  it('lets a live date through (#1747)', () => {
    expect(() => assertDateNotEnded(date({ openedAt: new Date(now.getTime() - HOUR) }), clock)).not.toThrow();
  });

  it('refuses a date a host ended with OCCURRENCE_ENDED (#1747)', () => {
    const ended = date({ openedAt: new Date(now.getTime() - HOUR), endedAt: new Date(now.getTime() - 60_000) });

    const refusal = refusalOf(() => assertDateNotEnded(ended, clock));

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect((refusal as CodedHttpException).getStatus()).toBe(400);
    expect((refusal as CodedHttpException).getResponse()).toMatchObject({
      code: 'OCCURRENCE_ENDED',
      message: t('errors.occurrence.live.ended'),
    });
  });

  // Nothing writes the end of a date that runs out on its own; the guard
  // works it out on the clock it is given, so a lowered setting applies to a
  // date that is live right now (#1747).
  it('refuses a date that ended on its own, on the clock it is given (#1747)', () => {
    const openedAt = new Date(now.getTime() - 2 * HOUR);
    const opened = date({ openedAt, startDate: openedAt, endDate: new Date(openedAt.getTime() + HOUR) });

    expect(() => assertDateNotEnded(opened, clock)).not.toThrow();
    expect(refusalOf(() => assertDateNotEnded(opened, { ...clock, autoEndHours: 1 }))).toBeInstanceOf(
      CodedHttpException,
    );
  });

  // A live date that is cancelled reads as ended from its cancel (#1747).
  it('refuses a live date that was cancelled (#1747)', () => {
    const cancelled = date({
      status: OccurrenceStatus.Cancelled,
      openedAt: new Date(now.getTime() - HOUR),
      cancelledAt: new Date(now.getTime() - 60_000),
    });

    // A cancelled date can't be reopened, so the message doesn't offer it.
    expect((refusalOf(() => assertDateNotEnded(cancelled, clock)) as CodedHttpException).getResponse()).toMatchObject({
      code: 'OCCURRENCE_ENDED',
      message: t('errors.occurrence.live.ended_cancelled'),
    });
  });
});

// For a caller that has worked out the live state already, so all its checks
// read one state (#1747).
describe('assertLiveStateNotEnded (#1747)', () => {
  it('lets a date that is not open or is live through (#1747)', () => {
    expect(() => assertLiveStateNotEnded(date(), OccurrenceLiveState.NotOpen)).not.toThrow();
    expect(() => assertLiveStateNotEnded(date(), OccurrenceLiveState.Live)).not.toThrow();
  });

  it('refuses an ended date with OCCURRENCE_ENDED, worded for its status (#1747)', () => {
    expect(
      (refusalOf(() => assertLiveStateNotEnded(date(), OccurrenceLiveState.Ended)) as CodedHttpException).getResponse(),
    ).toMatchObject({ code: 'OCCURRENCE_ENDED', message: t('errors.occurrence.live.ended') });
    expect(
      (
        refusalOf(() =>
          assertLiveStateNotEnded(date({ status: OccurrenceStatus.Cancelled }), OccurrenceLiveState.Ended),
        ) as CodedHttpException
      ).getResponse(),
    ).toMatchObject({ code: 'OCCURRENCE_ENDED', message: t('errors.occurrence.live.ended_cancelled') });
  });
});
