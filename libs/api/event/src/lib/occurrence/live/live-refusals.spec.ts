import { OccurrenceStatus } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import { OPEN_WINDOW_HOURS } from '../live-state';
import {
  assertConfirmed,
  occurrenceAlreadyLive,
  occurrenceEnded,
  occurrenceNotConfirmed,
  occurrenceNotEnded,
  occurrenceNotLive,
  occurrenceOpenTooEarly,
  occurrenceOpenTooLate,
} from './live-refusals';

const opensAt = new Date('2026-12-12T07:00:00.000Z');
const closesAt = new Date('2026-12-13T11:00:00.000Z');

describe('live date refusals (#1747)', () => {
  // Literal on purpose: reading the expected key from the map under test would
  // let two swapped entries pass (#1114).
  it.each([
    [OccurrenceStatus.Proposed, 'errors.occurrence.live.not_confirmed.proposed'],
    [OccurrenceStatus.Declined, 'errors.occurrence.live.not_confirmed.declined'],
    [OccurrenceStatus.Cancelled, 'errors.occurrence.live.not_confirmed.cancelled'],
  ] as const)(
    'occurrenceNotConfirmed(%s) is a 400 with the status under `state`, reading %s (#1114, #1747)',
    (status, key: I18nPath) => {
      const refusal = occurrenceNotConfirmed(status);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect(refusal.getStatus()).toBe(Http.BadRequest);
      expect(refusal.getResponse()).toMatchObject({
        statusCode: Http.BadRequest,
        code: 'OCCURRENCE_NOT_CONFIRMED',
        state: status,
        message: t(key),
      });
      // `status` is the HTTP status's in a problem body (#1114).
      expect(refusal.getResponse()).not.toHaveProperty('status');
    },
  );

  // A client can say when the window opens from `opensAt`, and the message
  // says how far ahead it does, so it never splices a date in (#1747).
  it('occurrenceOpenTooEarly is a 400 carrying when the window opens (#1747)', () => {
    const refusal = occurrenceOpenTooEarly(opensAt);

    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toMatchObject({
      code: 'OCCURRENCE_OPEN_TOO_EARLY',
      opensAt,
      message: t('errors.occurrence.live.open_too_early', { hours: OPEN_WINDOW_HOURS.beforeStart }),
    });
  });

  it('occurrenceOpenTooLate is a 400 carrying when the window closed (#1747)', () => {
    const refusal = occurrenceOpenTooLate(closesAt);

    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toMatchObject({
      code: 'OCCURRENCE_OPEN_TOO_LATE',
      closesAt,
      message: t('errors.occurrence.live.open_too_late', { hours: OPEN_WINDOW_HOURS.afterEnd }),
    });
  });

  // A cancelled date can't be reopened, so its message doesn't promise a
  // reopening, under the same code (#1747). Literal keys, as above.
  it.each([
    [OccurrenceStatus.Confirmed, 'errors.occurrence.live.ended'],
    [OccurrenceStatus.Cancelled, 'errors.occurrence.live.ended_cancelled'],
    [OccurrenceStatus.Declined, 'errors.occurrence.live.ended_cancelled'],
    [OccurrenceStatus.Proposed, 'errors.occurrence.live.ended_cancelled'],
  ] as const)(
    'occurrenceEnded(%s) is a 400 with OCCURRENCE_ENDED and no fields beside it, reading %s (#1747)',
    (status, key: I18nPath) => {
      const refusal = occurrenceEnded(status);

      expect(refusal.getStatus()).toBe(Http.BadRequest);
      expect(refusal.getResponse()).toEqual({
        statusCode: Http.BadRequest,
        error: 'Bad Request',
        code: 'OCCURRENCE_ENDED',
        message: t(key),
      });
    },
  );

  it.each([
    ['occurrenceAlreadyLive', occurrenceAlreadyLive, 'OCCURRENCE_ALREADY_LIVE', 'errors.occurrence.live.already_live'],
    ['occurrenceNotLive', occurrenceNotLive, 'OCCURRENCE_NOT_LIVE', 'errors.occurrence.live.not_live'],
    ['occurrenceNotEnded', occurrenceNotEnded, 'OCCURRENCE_NOT_ENDED', 'errors.occurrence.live.not_ended'],
  ] as const)('%s is a 400 with its own code and no fields beside it (#1747)', (_, refuse, code, key: I18nPath) => {
    const refusal = refuse();

    expect(refusal.getStatus()).toBe(Http.BadRequest);
    expect(refusal.getResponse()).toEqual({
      statusCode: Http.BadRequest,
      error: 'Bad Request',
      code,
      message: t(key),
    });
  });
});

// One guard for every caller that needs a Confirmed date: a host's open and
// reopen, and a check-in (#1747, #1748).
describe('assertConfirmed (#1747)', () => {
  it('passes a Confirmed date (#1747)', () => {
    expect(() => assertConfirmed({ status: OccurrenceStatus.Confirmed })).not.toThrow();
  });

  it.each([OccurrenceStatus.Proposed, OccurrenceStatus.Declined, OccurrenceStatus.Cancelled] as const)(
    'refuses a %s date with OCCURRENCE_NOT_CONFIRMED and its status as `state` (#1747)',
    (status) => {
      expect(() => assertConfirmed({ status })).toThrow(occurrenceNotConfirmed(status));
    },
  );
});
