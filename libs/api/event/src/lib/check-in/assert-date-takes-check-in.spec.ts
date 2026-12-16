import { OccurrenceStatus } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import type { LiveClock, LiveStateDate } from '../occurrence/live-state';
import { assertDateTakesCheckIn } from './assert-date-takes-check-in';
import type { CheckInBy } from './check-in-refusals';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-12T18:00:00.000Z');
const CLOCK: LiveClock = { autoEndHours: 12, selfCheckInHoursBeforeStart: 2, now: NOW };
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

/** A Confirmed date nobody has opened, which starts in an hour and runs four, with `overrides`. */
function date(overrides: Partial<LiveStateDate> = {}): LiveStateDate {
  return {
    cancelledAt: null,
    endDate: at(5),
    endedAt: null,
    openedAt: null,
    reopenedAt: null,
    startDate: at(1),
    status: OccurrenceStatus.Confirmed,
    ...overrides,
  };
}

const BOTH: readonly CheckInBy[] = ['self', 'host'];

/** The refusal's status and body, or `undefined` when the date takes the check-in. */
const refusalOf = (row: LiveStateDate, by: CheckInBy, clock: LiveClock = CLOCK) => {
  try {
    assertDateTakesCheckIn(row, clock, by);
  } catch (error) {
    expect(error).toBeInstanceOf(CodedHttpException);
    const refusal = error as CodedHttpException;

    return { status: refusal.getStatus(), ...(refusal.getResponse() as Record<string, unknown>) };
  }

  return undefined;
};

describe('assertDateTakesCheckIn (#1748)', () => {
  describe('a date nobody has opened', () => {
    it.each(BOTH)('takes a check-in by %s an hour before it starts (#1748)', (by) => {
      expect(refusalOf(date(), by)).toBeUndefined();
    });

    // Checking yourself in opens 2 hours before the start, and `opensAt` says
    // when that is, so a client can say it (#1748).
    it('refuses an attendee checking themselves in 3 hours before the start, saying when they can (#1748)', () => {
      const row = date({ startDate: at(3), endDate: at(7) });

      expect(refusalOf(row, 'self')).toMatchObject({
        status: 400,
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: at(1),
      });
    });

    // A host's check-in makes the date live, so it is allowed across the
    // whole window a host may open the date in: from 12 hours before (#1747).
    it("takes a host's check-in 3 hours before the start (#1748)", () => {
      expect(refusalOf(date({ startDate: at(3), endDate: at(7) }), 'host')).toBeUndefined();
    });

    it('takes an attendee checking themselves in exactly 2 hours before the start, and refuses one a moment sooner (#1748)', () => {
      const row = date({ startDate: at(2), endDate: at(6) });

      expect(refusalOf(row, 'self')).toBeUndefined();
      expect(refusalOf(row, 'self', { ...CLOCK, now: new Date(NOW.getTime() - 1) })).toMatchObject({
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: NOW,
      });
    });

    // How early an attendee checks themselves in is the server's setting,
    // read with the clock, so an admin's change applies to the next check-in
    // (#1748).
    it('counts the attendee’s own hours from the setting: at 4, takes one exactly 4 hours before the start and refuses one a moment sooner, saying 4 hours (#1748)', () => {
      const clock = { ...CLOCK, selfCheckInHoursBeforeStart: 4 };
      const row = date({ startDate: at(4), endDate: at(8) });

      expect(refusalOf(row, 'self', clock)).toBeUndefined();
      expect(refusalOf(row, 'self', { ...clock, now: new Date(NOW.getTime() - 1) })).toMatchObject({
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: NOW,
        message: t('errors.event_check_in.not_open_yet.self', { hours: 4 }),
      });
    });

    // At 0 an attendee waits for the start, and the message says so rather
    // than "0 hours before" (#1748).
    it('at 0 hours, takes the attendee’s own check-in from the start, and refuses one a moment sooner in words for the start (#1748)', () => {
      const clock = { ...CLOCK, selfCheckInHoursBeforeStart: 0 };
      const row = date({ startDate: NOW, endDate: at(4) });

      expect(refusalOf(row, 'self', clock)).toBeUndefined();
      expect(refusalOf(row, 'self', { ...clock, now: new Date(NOW.getTime() - 1) })).toMatchObject({
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: NOW,
        message: t('errors.event_check_in.not_open_yet.self_at_start'),
      });
    });

    it('at 1 hour, says "an hour" rather than "1 hours" (#1748)', () => {
      const row = date({ startDate: at(2), endDate: at(6) });

      expect(refusalOf(row, 'self', { ...CLOCK, selfCheckInHoursBeforeStart: 1 })).toMatchObject({
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: at(1),
        message: t('errors.event_check_in.not_open_yet.self_one_hour'),
      });
    });

    // The setting moves only the attendee's own bound: a host's stays the
    // opening window's (#1747, #1748).
    it("leaves a host's bound at the opening window whatever the setting (#1748)", () => {
      const row = date({ startDate: at(13), endDate: at(17) });

      expect(refusalOf(row, 'host', { ...CLOCK, selfCheckInHoursBeforeStart: 12 })).toMatchObject({
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: at(1),
        message: t('errors.event_check_in.not_open_yet.host', { hours: 12 }),
      });
    });

    it("refuses a host's check-in before the opening window, saying when it opens (#1748)", () => {
      const row = date({ startDate: at(13), endDate: at(17) });

      expect(refusalOf(row, 'host')).toMatchObject({
        status: 400,
        code: 'CHECK_IN_NOT_OPEN_YET',
        opensAt: at(1),
      });
      // The same moment refuses the attendee too, by their own, later bound.
      expect(refusalOf(row, 'self')).toMatchObject({ code: 'CHECK_IN_NOT_OPEN_YET', opensAt: at(11) });
    });

    it("takes a host's check-in exactly 12 hours before the start (#1748)", () => {
      expect(refusalOf(date({ startDate: at(12), endDate: at(16) }), 'host')).toBeUndefined();
    });

    // A date with no start has nothing to count 2 hours back from, so an
    // attendee waits for a host, who may open it or check someone in at any
    // time (#1747, #1748).
    it('refuses an attendee checking themselves in to a date with no start, with no opensAt, and takes a host’s check-in (#1748)', () => {
      const row = date({ startDate: null, endDate: null });

      const refusal = refusalOf(row, 'self');
      expect(refusal).toMatchObject({ status: 400, code: 'CHECK_IN_NOT_OPEN_YET', opensAt: null });
      expect(refusalOf(row, 'host')).toBeUndefined();
    });

    // Once the window to open the date has closed, a check-in can no longer
    // make it live, for a host or an attendee alike (#1747). The caller asked
    // to check in, not to open a date, so the refusal is the check-in's own,
    // the pair of CHECK_IN_NOT_OPEN_YET (#1748).
    it.each(BOTH)(
      'refuses a check-in by %s once the opening window has closed, with CHECK_IN_TOO_LATE and when it closed (#1748)',
      (by) => {
        const row = date({ startDate: at(-20), endDate: at(-12) });

        expect(refusalOf(row, by)).toMatchObject({
          status: 400,
          code: 'CHECK_IN_TOO_LATE',
          closesAt: NOW,
        });
        // A moment before it closes, the date still takes it.
        expect(refusalOf(row, by, { ...CLOCK, now: new Date(NOW.getTime() - 1) })).toBeUndefined();
      },
    );
  });

  describe('a live date', () => {
    // A host has opened it, or someone has been checked in: the night has
    // begun, so an attendee no longer waits for 2 hours before the start, nor
    // for a start at all (#1748).
    it.each([
      [
        'a date a host opened 10 hours before its start',
        date({ startDate: at(10), endDate: at(14), openedAt: at(-1) }),
      ],
      ['a date with no start that a host opened', date({ startDate: null, endDate: null, openedAt: at(-1) })],
      [
        'a date past its scheduled end, still within the auto-end hours',
        date({ startDate: at(-6), endDate: at(-2), openedAt: at(-6) }),
      ],
    ])('takes a check-in by anyone to %s (#1748)', (_, row) => {
      expect(refusalOf(row, 'self')).toBeUndefined();
      expect(refusalOf(row, 'host')).toBeUndefined();
    });

    // Check-ins share the event's lock, so a host's first check-in can open
    // the date after an attendee's read its clock. That open came later, so
    // the attendee's is judged as one to a date nobody had opened, and is
    // refused when it is too early (#1748).
    it('judges a check-in on a date opened after its clock as one to a date nobody has opened (#1748)', () => {
      const row = date({ startDate: at(3), endDate: at(7), openedAt: new Date(NOW.getTime() + 1) });

      expect(refusalOf(row, 'self')).toMatchObject({ status: 400, code: 'CHECK_IN_NOT_OPEN_YET', opensAt: at(1) });
      expect(refusalOf(row, 'host')).toBeUndefined();
    });

    it('takes a check-in by anyone to a date opened at the same instant as its clock (#1748)', () => {
      const row = date({ startDate: at(3), endDate: at(7), openedAt: NOW });

      expect(refusalOf(row, 'self')).toBeUndefined();
      expect(refusalOf(row, 'host')).toBeUndefined();
    });
  });

  describe('a date that takes no check-in', () => {
    it.each([OccurrenceStatus.Proposed, OccurrenceStatus.Declined, OccurrenceStatus.Cancelled] as const)(
      'refuses a %s date with OCCURRENCE_NOT_CONFIRMED and its status as `state` (#1748)',
      (status) => {
        for (const by of BOTH) {
          expect(refusalOf(date({ status }), by)).toMatchObject({
            status: 400,
            code: 'OCCURRENCE_NOT_CONFIRMED',
            state: status,
          });
        }
      },
    );

    it.each(BOTH)('refuses a check-in by %s to a date a host ended, with OCCURRENCE_ENDED (#1748)', (by) => {
      const row = date({ startDate: at(-2), endDate: at(2), openedAt: at(-2), endedAt: at(-1) });

      expect(refusalOf(row, by)).toMatchObject({ status: 400, code: 'OCCURRENCE_ENDED' });
    });

    // Nothing writes the end of a date that runs out on its own. An admin who
    // lowers the setting to 1 hour ends a date that went live 2 hours ago, on
    // the next check-in, with no job and no error (#1747).
    it.each(BOTH)(
      'refuses a check-in by %s to a date past its automatic end, once the setting is lowered to 1 hour (#1748)',
      (by) => {
        const row = date({ startDate: at(-2), endDate: null, openedAt: at(-2) });

        // Control: on the default 12 hours the same date is live.
        expect(refusalOf(row, by)).toBeUndefined();
        expect(refusalOf(row, by, { ...CLOCK, autoEndHours: 1 })).toMatchObject({
          status: 400,
          code: 'OCCURRENCE_ENDED',
        });
      },
    );

    // A date cancelled while it was live did happen, and ended with its
    // cancel: the caller is told it has ended, in the words for a cancelled
    // date, as every other change to it is (#1747). "It can't go live" would
    // be wrong of a date that did.
    it.each(BOTH)('refuses a check-in by %s to a date cancelled while live, with OCCURRENCE_ENDED (#1748)', (by) => {
      const row = date({ status: OccurrenceStatus.Cancelled, openedAt: at(-1), cancelledAt: at(0) });

      expect(refusalOf(row, by)).toMatchObject({
        status: 400,
        code: 'OCCURRENCE_ENDED',
        message: t('errors.occurrence.live.ended_cancelled'),
      });
    });

    it('refuses a date a host ended and then cancelled with OCCURRENCE_ENDED too (#1748)', () => {
      const row = date({
        status: OccurrenceStatus.Cancelled,
        openedAt: at(-3),
        endedAt: at(-2),
        cancelledAt: at(-1),
      });

      expect(refusalOf(row, 'host')).toMatchObject({
        code: 'OCCURRENCE_ENDED',
        message: t('errors.occurrence.live.ended_cancelled'),
      });
    });

    // Control for the two above: cancelled before anyone opened it, the date
    // never went live, so its status is what the caller is told.
    it('keeps OCCURRENCE_NOT_CONFIRMED for a date cancelled before it was ever live (#1748)', () => {
      const row = date({ status: OccurrenceStatus.Cancelled, cancelledAt: at(-1) });

      expect(refusalOf(row, 'host')).toMatchObject({ code: 'OCCURRENCE_NOT_CONFIRMED', state: 'Cancelled' });
    });
  });
});
