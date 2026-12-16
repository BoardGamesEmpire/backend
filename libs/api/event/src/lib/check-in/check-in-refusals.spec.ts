import type { I18nPath } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { OPEN_WINDOW_HOURS } from '../occurrence/live-state';
import {
  checkInAlreadyExists,
  checkInAttendeeRemoved,
  checkInNotAttending,
  checkInNotFound,
  checkInNotOpenYet,
  checkInTooLate,
} from './check-in-refusals';
import { SELF_CHECK_IN_HOURS_BEFORE_START } from './constants';

const opensAt = new Date('2026-12-12T17:00:00.000Z');

describe('check-in refusals (#1748)', () => {
  // Checking yourself in opens two hours before the start, a number the
  // message, the route's description and the client all read from here.
  it('lets an attendee check themselves in from 2 hours before a date starts (#1748)', () => {
    expect(SELF_CHECK_IN_HOURS_BEFORE_START).toBe(2);
  });

  // A client can say when check-in opens from `opensAt`. The message says how
  // far ahead of the start that is, never a time, since an event has no time
  // zone to write one in (#980).
  it('checkInNotOpenYet tells an attendee checking themselves in how long before the start they can (#1748)', () => {
    const refusal = checkInNotOpenYet(opensAt, 'self');

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_NOT_OPEN_YET',
      opensAt,
      message: t('errors.event_check_in.not_open_yet.self', { hours: 2 }),
    });
  });

  // A date with no start has no time to count back from: only a host's open,
  // or a host's check-in, lets an attendee check themselves in, so `opensAt`
  // is null and the message says what they are waiting for (#1748).
  it('checkInNotOpenYet carries a null opensAt for a date with no start, and says a host opens it (#1748)', () => {
    const refusal = checkInNotOpenYet(null, 'self');

    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_NOT_OPEN_YET',
      opensAt: null,
      message: t('errors.event_check_in.not_open_yet.self_no_start'),
    });
  });

  // A host's check-in on a date nobody has opened makes it live, so it waits
  // for the date's opening window, whose hours its message gives (#1747).
  it('checkInNotOpenYet tells a host how long before the start a date takes its first check-in (#1748)', () => {
    const refusal = checkInNotOpenYet(opensAt, 'host');

    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_NOT_OPEN_YET',
      opensAt,
      message: t('errors.event_check_in.not_open_yet.host', { hours: OPEN_WINDOW_HOURS.beforeStart }),
    });
  });

  // The pair of CHECK_IN_NOT_OPEN_YET, for a date nobody opened whose window
  // has closed. A caller who asked to check in is told so in check-in words,
  // not that it is too late to open the date (#1748).
  it('checkInTooLate says when the date stopped taking a first check-in (#1748)', () => {
    const closesAt = new Date('2026-12-12T05:00:00.000Z');
    const refusal = checkInTooLate(closesAt);

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_TOO_LATE',
      closesAt,
      message: t('errors.event_check_in.too_late', { hours: OPEN_WINDOW_HOURS.afterEnd }),
    });
  });

  // Literal keys on purpose: reading them from the code under test would let
  // two swapped entries pass (#1114).
  it.each([
    [
      'checkInAlreadyExists',
      checkInAlreadyExists,
      Http.Conflict,
      'Conflict',
      'CHECK_IN_ALREADY_EXISTS',
      'errors.event_check_in.already_exists',
    ],
    [
      'checkInAttendeeRemoved',
      checkInAttendeeRemoved,
      Http.BadRequest,
      'Bad Request',
      'CHECK_IN_ATTENDEE_REMOVED',
      'errors.event_check_in.attendee_removed',
    ],
    [
      'checkInNotAttending',
      checkInNotAttending,
      Http.BadRequest,
      'Bad Request',
      'CHECK_IN_NOT_ATTENDING',
      'errors.event_check_in.not_attending',
    ],
    [
      'checkInNotFound',
      checkInNotFound,
      Http.NotFound,
      'Not Found',
      'CHECK_IN_NOT_FOUND',
      'errors.event_check_in.not_found',
    ],
  ] as const)(
    '%s is a %i with its own code and no fields beside it (#1748)',
    (_, refuse, status, error, code, key: I18nPath) => {
      const refusal = refuse();

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect(refusal.getStatus()).toBe(status);
      expect(refusal.getResponse()).toEqual({ statusCode: status, error, code, message: t(key) });
    },
  );
});
