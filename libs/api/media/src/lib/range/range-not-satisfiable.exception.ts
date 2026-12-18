import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

/**
 * The requested part of a media's bytes lies outside them: 416
 * `MEDIA_RANGE_NOT_SATISFIABLE`. It carries the media's `size` so the stream
 * route can answer with the unsatisfied-range form of `Content-Range` (RFC 9110
 * §14.4), which the service has no response to set (#62).
 */
export class RangeNotSatisfiableException extends CodedHttpException {
  constructor(readonly size: number) {
    super(Http.RangeNotSatisfiable, 'MEDIA_RANGE_NOT_SATISFIABLE', t('errors.media_object.range_not_satisfiable'));
  }
}
