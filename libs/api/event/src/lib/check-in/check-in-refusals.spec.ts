import { EventParticipationStatus } from '@bge/database';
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

const opensAt = new Date('2026-12-12T17:00:00.000Z');

describe('check-in refusals (#1748)', () => {
  // A client can say when check-in opens from `opensAt`. The message says how
  // far ahead of the start that is, never a time, since an event has no time
  // zone to write one in (#980). The hours are the server's setting, which
  // the caller passes in (#1748).
  it('checkInNotOpenYet tells an attendee checking themselves in how long before the start they can (#1748)', () => {
    const refusal = checkInNotOpenYet(opensAt, 'self', 3);

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_NOT_OPEN_YET',
      opensAt,
      message: t('errors.event_check_in.not_open_yet.self', { hours: 3 }),
    });
  });

  // "0 hours before" and "1 hours before" would be wrong, so each has its own
  // whole sentence (#1748).
  it.each([
    [0, 'errors.event_check_in.not_open_yet.self_at_start'],
    [1, 'errors.event_check_in.not_open_yet.self_one_hour'],
  ] as const)('checkInNotOpenYet says %d hours in a sentence of its own (#1748)', (hours, key) => {
    expect(checkInNotOpenYet(opensAt, 'self', hours).getResponse()).toMatchObject({
      code: 'CHECK_IN_NOT_OPEN_YET',
      message: t(key),
    });
  });

  // A date with no start has no time to count back from: only a host's open,
  // or a host's check-in, lets an attendee check themselves in, so `opensAt`
  // is null and the message says what they are waiting for (#1748).
  it('checkInNotOpenYet carries a null opensAt for a date with no start, and says a host opens it (#1748)', () => {
    const refusal = checkInNotOpenYet(null, 'self', 2);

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
    const refusal = checkInNotOpenYet(opensAt, 'host', OPEN_WINDOW_HOURS.beforeStart);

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

  // A refusal carries the record's status as `state`, as every refusal
  // does (#1114), so a client can name the RSVP that stopped the check-in.
  it('checkInNotAttending is a 400 with its own code, carrying the RSVP as `state` (#1114, #1748)', () => {
    const refusal = checkInNotAttending(EventParticipationStatus.NotAttending);

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code: 'CHECK_IN_NOT_ATTENDING',
      state: EventParticipationStatus.NotAttending,
      message: t('errors.event_check_in.not_attending'),
    });
  });
});
