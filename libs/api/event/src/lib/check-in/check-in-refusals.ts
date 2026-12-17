import type { EventParticipationStatus } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { OPEN_WINDOW_HOURS } from '../occurrence/live-state';

/**
 * Whose rules a check-in follows (#1748): `self` when the acting user checks
 * themselves in, `host` when they check in anyone else.
 */
export type CheckInBy = 'self' | 'host';

/**
 * 400 for a check-in to a date nobody has opened, made before the date takes
 * one (#1748). `opensAt` says when it does, and is null for an attendee
 * checking themselves in to a date with no start, which only a host's open or
 * a host's check-in makes live. The message says how long before the start
 * that is, `hoursBeforeStart`, never a time, since an event has no time zone
 * to write one in (#980): the server's setting for `self`, the opening
 * window's for `host`.
 */
export function checkInNotOpenYet(opensAt: Date | null, by: CheckInBy, hoursBeforeStart: number): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'CHECK_IN_NOT_OPEN_YET',
    notOpenYetMessage(opensAt, by, hoursBeforeStart),
    { fields: { opensAt } },
  );
}

function notOpenYetMessage(opensAt: Date | null, by: CheckInBy, hoursBeforeStart: number): I18nMessage {
  if (by === 'host') {
    return t('errors.event_check_in.not_open_yet.host', { hours: hoursBeforeStart });
  }

  if (opensAt === null) {
    return t('errors.event_check_in.not_open_yet.self_no_start');
  }

  // The setting may be 0 or 1, which "{hours} hours before" would put wrongly.
  if (hoursBeforeStart === 0) {
    return t('errors.event_check_in.not_open_yet.self_at_start');
  }

  if (hoursBeforeStart === 1) {
    return t('errors.event_check_in.not_open_yet.self_one_hour');
  }

  return t('errors.event_check_in.not_open_yet.self', { hours: hoursBeforeStart });
}

/**
 * 400 for a check-in to a date nobody has opened, made once the date's
 * opening window has closed, so it can no longer go live (#1748). The pair of
 * {@link checkInNotOpenYet}: `closesAt` says when the window closed. A caller
 * who asked to check in is told so in a check-in's words, not that it is too
 * late to open the date.
 */
export function checkInTooLate(closesAt: Date): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'CHECK_IN_TOO_LATE',
    t('errors.event_check_in.too_late', { hours: OPEN_WINDOW_HOURS.afterEnd }),
    { fields: { closesAt } },
  );
}

/** 409 for a second check-in of an attendee to the same date (#1748). */
export function checkInAlreadyExists(): CodedHttpException {
  return new CodedHttpException(Http.Conflict, 'CHECK_IN_ALREADY_EXISTS', t('errors.event_check_in.already_exists'));
}

/** 400 for a check-in of an attendee who was removed from the event (#1748). */
export function checkInAttendeeRemoved(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'CHECK_IN_ATTENDEE_REMOVED',
    t('errors.event_check_in.attendee_removed'),
  );
}

/**
 * 400 for an attendee whose RSVP says they aren't attending checking
 * themselves in (#1748). `state` carries the RSVP, as every refusal carries a
 * record's status (#1114).
 */
export function checkInNotAttending(state: EventParticipationStatus): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'CHECK_IN_NOT_ATTENDING', t('errors.event_check_in.not_attending'), {
    fields: { state },
  });
}

/** 404 for an undo of a check-in that isn't one of the date's (#1748). */
export function checkInNotFound(): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'CHECK_IN_NOT_FOUND', t('errors.event_check_in.not_found'));
}
