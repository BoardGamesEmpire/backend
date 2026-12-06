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

/**
 * The refusal for a name another store already has, compared ignoring case,
 * on an add or a rename (#933). `name` is the name sent, so the message
 * repeats what the server admin typed.
 */
export function storeNameTaken(name: string): CodedHttpException {
  return new CodedHttpException(Http.Conflict, 'STORE_NAME_TAKEN', t('errors.store.name_taken', { name }));
}

/** An edit to a store that names no field to change (#933). */
export function nothingToUpdate(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'NOTHING_TO_UPDATE', t('common.at_least_one_field'));
}
