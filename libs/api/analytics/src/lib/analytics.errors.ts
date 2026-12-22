import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

/**
 * The refusal when a batch holds the account id of whoever sent it, which would
 * tell every recipient who they are (#49). The message leaves the id out.
 */
export function analyticsNamesSender(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'ANALYTICS_NAMES_SENDER', t('errors.analytics.names_sender'));
}

/**
 * The refusal when no sink the batch names has room, or the server is shutting
 * down (#49). Nothing was delivered, so the app keeps its events and sends them
 * again later.
 */
export function analyticsBusy(): CodedHttpException {
  return new CodedHttpException(Http.ServiceUnavailable, 'ANALYTICS_BUSY', t('errors.analytics.busy'));
}
