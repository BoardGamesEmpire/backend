import type { MessageTranslator } from '@bge/i18n-core';
import { t } from '@bge/i18n-core';
import { Logger } from '@nestjs/common';
import { renderMarkerOrKey } from './render-marker';

describe('renderMarkerOrKey (#1603)', () => {
  const translate = jest.fn<unknown, Parameters<MessageTranslator['translate']>>();
  const i18n: MessageTranslator = { translate };
  let logged: jest.SpyInstance;

  beforeEach(() => {
    translate.mockReset();
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => logged.mockRestore());

  it('answers the text in the language it was given, and logs nothing', () => {
    translate.mockReturnValue('Langue introuvable');

    expect(renderMarkerOrKey(t('errors.language.not_found', { id: '42' }), i18n, 'fr')).toBe('Langue introuvable');
    expect(translate).toHaveBeenCalledWith('errors.language.not_found', { lang: 'fr', args: { id: '42' } });
    expect(logged).not.toHaveBeenCalled();
  });

  it('answers the key when the catalog entry cannot render, and logs why', () => {
    const malformed = new Error('no transformer named "x"');
    translate.mockImplementation(() => {
      throw malformed;
    });

    expect(renderMarkerOrKey(t('errors.language.not_found', { id: '42' }), i18n, 'fr')).toBe(
      'errors.language.not_found',
    );
    expect(logged.mock.calls).toEqual([
      [`Could not render 'errors.language.not_found' in 'fr': ${malformed.message}`, malformed.stack],
    ]);
  });
});
