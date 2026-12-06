import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';

/**
 * The refusal for a store that doesn't exist (#933). A store is retired,
 * never deleted, so an id that was once a store is never missing; this is for
 * an id that never was one.
 */
export function storeNotFound(id: string): CodedHttpException {
  return new CodedHttpException(Http.NotFound, 'STORE_NOT_FOUND', t('errors.store.not_found', { id }));
}
