import { t } from '@bge/i18n-core';
import { CodedHttpException } from './coded-http.exception';
import { SEARCH_LANGUAGE_INVALID, searchLanguageTag } from './search-language-tag';

describe('searchLanguageTag (#39)', () => {
  it('answers the tag in canonical form, so one language is asked for in one spelling', () => {
    expect(searchLanguageTag('PT-br')).toBe('pt-BR');
  });

  // Clients send an empty field for one the user left alone, and a JSON body
  // can send null. Neither is a mistake worth a refusal.
  it.each([undefined, null, '', '  '])('counts %p as left out', (sent) => {
    expect(searchLanguageTag(sent)).toBeUndefined();
  });

  it.each(['english', 'de-@@'])('refuses %p, which is no language tag, with a code and the tag it was sent', (sent) => {
    let refusal: unknown;
    try {
      searchLanguageTag(sent);
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect((refusal as CodedHttpException).getStatus()).toBe(400);
    expect((refusal as CodedHttpException).getResponse()).toMatchObject({
      code: SEARCH_LANGUAGE_INVALID,
      message: t('errors.search_language.invalid', { tag: sent }),
    });
  });
});
