import type { I18nTranslations } from '@bge/i18n-core';
import { I18N_CATALOG_DIR, renderI18nMessage, t } from '@bge/i18n-core';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { I18nModule, I18nService } from 'nestjs-i18n';
import { FALLBACK_LOCALE } from './locale.constants';

/** A class instance whose own text holds a dollar sign. */
class Labelled {
  toString(): string {
    return '$t(errors.game.not_found)';
  }
}

/**
 * The helper over the real `I18nService` and the shipped `en` catalog, where a
 * stub translator could not show what nestjs-i18n makes of an arg. Passing the
 * service in without a cast also holds it to `MessageTranslator`, which
 * `@bge/i18n-core` declares without loading nestjs-i18n.
 */
describe('renderI18nMessage (real catalog, #1603)', () => {
  let moduleRef: TestingModule;
  let i18n: I18nService<I18nTranslations>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
    }).compile();
    await moduleRef.init();
    i18n = moduleRef.get(I18nService);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it.each(['$t(errors.game.not_found)', '$t(', '{id}', '{{id}}', 'a $& $1 $$ b', '<b>x</b> & "q"', '\uFDD0$\uFDD1'])(
    'shows %s as written',
    (id) => {
      expect(renderI18nMessage(t('errors.language.not_found', { id }), i18n, FALLBACK_LOCALE)).toBe(
        `Language with id ${id} not found`,
      );
    },
  );

  it.each([
    ['a URL', new URL('https://bge.test/$t(errors.game.not_found)'), 'https://bge.test/$t(errors.game.not_found)'],
    ['an object with its own text', new Labelled(), '$t(errors.game.not_found)'],
    ['an object literal with its own text', { toString: () => '$t(' }, '$t('],
  ])('shows the text of %s as written', (_, id, text) => {
    expect(renderI18nMessage(t('errors.language.not_found', { id }), i18n, FALLBACK_LOCALE)).toBe(
      `Language with id ${text} not found`,
    );
  });

  describe('a marker inside the args (#1603)', () => {
    it('renders it inside the message', () => {
      expect(
        renderI18nMessage(
          t('errors.language.not_found', { id: t('errors.game.not_found', { id: '7' }) }),
          i18n,
          FALLBACK_LOCALE,
        ),
      ).toBe('Language with id Game with ID 7 not found not found');
    });

    it('renders one that came back from JSON', () => {
      const rehydrated: unknown = JSON.parse(JSON.stringify(t('errors.game.not_found', { id: '7' })));

      expect(renderI18nMessage(t('errors.language.not_found', { id: rehydrated }), i18n, FALLBACK_LOCALE)).toBe(
        'Language with id Game with ID 7 not found not found',
      );
    });

    it('shows text put into the nested marker as written', () => {
      expect(
        renderI18nMessage(
          t('errors.language.not_found', { id: t('errors.game.not_found', { id: '$t(errors.game.not_found)' }) }),
          i18n,
          FALLBACK_LOCALE,
        ),
      ).toBe('Language with id Game with ID $t(errors.game.not_found) not found not found');
    });

    const inner = t('errors.game.not_found', { id: '7' });
    const fromJson: unknown = JSON.parse(JSON.stringify(inner));

    it.each([
      ['live', inner],
      ['that came back from JSON', fromJson],
    ])('treats a marker two levels down, %s, as any other object in the args', (_, id) => {
      expect(
        renderI18nMessage(
          t('errors.language.not_found', { id: t('errors.game.not_found', { id }) }),
          i18n,
          FALLBACK_LOCALE,
        ),
      ).toBe('Language with id Game with ID [object Object] not found not found');
    });
  });
});
