import { FALLBACK_LOCALE, I18N_CATALOG_DIR, LocaleResolutionService, t } from '@bge/i18n';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { I18nModule } from 'nestjs-i18n';
import { WsTranslator } from './ws-translator';

/**
 * The translator over the real `I18nService` and the shipped `en` catalog. How
 * the gateways use it is pinned in their own specs.
 */
describe('WsTranslator (real catalog)', () => {
  let moduleRef: TestingModule;
  let translator: WsTranslator;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
      providers: [
        WsTranslator,
        // Never asked: the case passes the locale.
        { provide: LocaleResolutionService, useValue: {} },
      ],
    }).compile();
    await moduleRef.init();
    translator = moduleRef.get(WsTranslator);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('shows text put into a message as written (#1603)', () => {
    const id = '$t(errors.game.not_found)';

    expect(translator.translate(FALLBACK_LOCALE, t('errors.language.not_found', { id }))).toBe(
      `Language with id ${id} not found`,
    );
  });
});
