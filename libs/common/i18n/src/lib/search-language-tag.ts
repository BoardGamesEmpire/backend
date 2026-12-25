import { t } from '@bge/i18n-core';
import { canonicalizeTag } from '@bge/locale';
import { Http } from '@status/codes';
import { CodedHttpException } from './coded-http.exception';

/** The stable code a search language that is no language tag is refused with (#39). */
export const SEARCH_LANGUAGE_INVALID = 'SEARCH_LANGUAGE_INVALID';

/**
 * The search language a request names, as a canonical language tag, or
 * undefined when it names none: a field left out, null or blank (#39).
 *
 * Throws a 400 for anything else. Asked in a language that isn't one, a
 * DataGateway would answer in its own default, and the client would never
 * learn that its choice was dropped.
 */
export function searchLanguageTag(sent: string | null | undefined): string | undefined {
  const named = sent?.trim();
  if (!named) {
    return undefined;
  }

  const tag = canonicalizeTag(named);
  if (tag === null) {
    throw new CodedHttpException(
      Http.BadRequest,
      SEARCH_LANGUAGE_INVALID,
      t('errors.search_language.invalid', { tag: named }),
    );
  }

  return tag;
}
