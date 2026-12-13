import { CodedHttpException, t } from '@bge/i18n';
import { HttpException } from '@nestjs/common';
import { Http } from '@status/codes';

/** The stable code of {@link liveTopicNotFound} (#1533). */
export const LIVE_TOPIC_NOT_FOUND = 'LIVE_TOPIC_NOT_FOUND';

/** The stable code of {@link liveTopicInvalid} (#1533). */
export const LIVE_TOPIC_INVALID = 'LIVE_TOPIC_INVALID';

/** The stable code of {@link liveTopicLimitReached} (#1533). */
export const LIVE_TOPIC_LIMIT_REACHED = 'LIVE_TOPIC_LIMIT_REACHED';

/**
 * The stable code of {@link liveTopicUnavailable}, and the live namespace's
 * fallback for a check that couldn't decide and carries no code of its own
 * (#1534).
 */
export const LIVE_TOPIC_UNAVAILABLE = 'LIVE_TOPIC_UNAVAILABLE';

/**
 * 404 for a live topic that can't be found or can't be read by the
 * subscriber. One answer for both, so a subscriber learns nothing of what they
 * may not see (#1533).
 */
export function liveTopicNotFound(): CodedHttpException {
  return new CodedHttpException(Http.NotFound, LIVE_TOPIC_NOT_FOUND, t('errors.live_topic.not_found'));
}

/**
 * 400 for a live topic that no registered live topic type parses (#1533). A
 * malformed or over-long frame never gets this far: the validation pipe
 * refuses it with the plain validation 400.
 */
export function liveTopicInvalid(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, LIVE_TOPIC_INVALID, t('errors.live_topic.invalid'));
}

/** 409 for a socket already following `max` live topics. The limit is kept as a field (#1533). */
export function liveTopicLimitReached(max: number): CodedHttpException {
  return new CodedHttpException(
    Http.Conflict,
    LIVE_TOPIC_LIMIT_REACHED,
    t('errors.live_topic.limit_reached', { max }),
    { fields: { max } },
  );
}

/**
 * 503 for a live topic whose access a re-check couldn't decide. The subscriber may try following it again in a
 * moment (#1534).
 */
export function liveTopicUnavailable(): CodedHttpException {
  return new CodedHttpException(Http.ServiceUnavailable, LIVE_TOPIC_UNAVAILABLE, t('errors.live_topic.unavailable'));
}

/**
 * Whether a failed check of a subscriber is a refusal: an HTTP exception
 * below 500, as a subscribe is refused with. Anything else, a 5xx included,
 * means the check couldn't decide, which is a failure to log (#1534).
 */
export const isRefusal = (error: unknown): error is HttpException =>
  error instanceof HttpException && error.getStatus() < Http.InternalServerError;
