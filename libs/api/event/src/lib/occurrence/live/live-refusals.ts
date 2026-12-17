import { OccurrenceStatus } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { OPEN_WINDOW_HOURS } from '../live-state';

/** A date status other than Confirmed: the ones a date can't go live from (#1747). */
export type UnconfirmedOccurrenceStatus = Exclude<OccurrenceStatus, typeof OccurrenceStatus.Confirmed>;

/**
 * One whole sentence per status a date can't go live from, so a refusal never
 * splices the enum's name into its message (#1114). Keyed by every status but
 * Confirmed: a new status won't compile until it has a sentence.
 */
const NOT_CONFIRMED_MESSAGE = {
  [OccurrenceStatus.Proposed]: 'errors.occurrence.live.not_confirmed.proposed',
  [OccurrenceStatus.Declined]: 'errors.occurrence.live.not_confirmed.declined',
  [OccurrenceStatus.Cancelled]: 'errors.occurrence.live.not_confirmed.cancelled',
} as const satisfies Record<UnconfirmedOccurrenceStatus, I18nPath>;

/**
 * 400 for a date that isn't Confirmed, which only a Confirmed date can be
 * (#1747). A cancelled event's dates are Cancelled, so this answers for them
 * too. `state` carries the date's status, as every refusal carries a record's
 * status (#1114).
 */
export function occurrenceNotConfirmed(status: UnconfirmedOccurrenceStatus): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'OCCURRENCE_NOT_CONFIRMED', t(NOT_CONFIRMED_MESSAGE[status]), {
    fields: { state: status },
  });
}

/**
 * Refuses a date that isn't Confirmed with {@link occurrenceNotConfirmed}
 * (#1747): only a Confirmed date can go live, be reopened, or take a check-in
 * (#1748). The date's status alone decides, since a cancelled event's dates
 * are Cancelled, under the same lock (#795).
 */
export function assertConfirmed(date: { status: OccurrenceStatus }): void {
  if (date.status !== OccurrenceStatus.Confirmed) {
    throw occurrenceNotConfirmed(date.status);
  }
}

/**
 * 400 for an open before the date's window opens (#1747). `opensAt` says when
 * it does; the message says how long before the start that is, never a time,
 * since an event has no time zone to write one in (#980).
 */
export function occurrenceOpenTooEarly(opensAt: Date): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'OCCURRENCE_OPEN_TOO_EARLY',
    t('errors.occurrence.live.open_too_early', { hours: OPEN_WINDOW_HOURS.beforeStart }),
    { fields: { opensAt } },
  );
}

/** 400 for an open once the date's window has closed (#1747). `closesAt` says when it did. */
export function occurrenceOpenTooLate(closesAt: Date): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'OCCURRENCE_OPEN_TOO_LATE',
    t('errors.occurrence.live.open_too_late', { hours: OPEN_WINDOW_HOURS.afterEnd }),
    { fields: { closesAt } },
  );
}

/** 400 for an open of a date that is live already (#1747). */
export function occurrenceAlreadyLive(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'OCCURRENCE_ALREADY_LIVE', t('errors.occurrence.live.already_live'));
}

/**
 * 400 for a change to a date that has ended (#1747). A Confirmed date ended by
 * a host's end or on its own, which a host can reopen. A live date that was
 * cancelled ended with its cancel, and a cancelled date can't be reopened, so
 * the message doesn't promise it. One code serves both, so a client branches
 * on the code alone.
 */
export function occurrenceEnded(status: OccurrenceStatus): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'OCCURRENCE_ENDED',
    t(
      status === OccurrenceStatus.Confirmed ? 'errors.occurrence.live.ended' : 'errors.occurrence.live.ended_cancelled',
    ),
  );
}

/** 400 for an end of a date nobody has opened (#1747). */
export function occurrenceNotLive(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'OCCURRENCE_NOT_LIVE', t('errors.occurrence.live.not_live'));
}

/** 400 for a reopening of a date that hasn't ended (#1747). */
export function occurrenceNotEnded(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'OCCURRENCE_NOT_ENDED', t('errors.occurrence.live.not_ended'));
}
