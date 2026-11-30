import { t } from '@bge/i18n-core';
import { Http } from '@status/codes';
import type { CodedHttpExceptionOptions } from './coded-http.exception';
import { CodedHttpException } from './coded-http.exception';

/**
 * The request's path holds characters the server can't read, so no route or
 * row can be found from it (#1261). 400 rather than 404: a client may read a
 * 404 as "already removed" (#634), and nothing was looked up.
 */
export class RequestPathUnreadableException extends CodedHttpException {
  constructor(options: Pick<CodedHttpExceptionOptions, 'cause'> = {}) {
    super(Http.BadRequest, 'REQUEST_PATH_UNREADABLE', t('errors.request.path_unreadable'), options);
  }
}
