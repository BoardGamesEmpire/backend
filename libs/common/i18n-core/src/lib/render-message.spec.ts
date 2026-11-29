import type { MessageTranslator } from './render-message';
import { renderI18nMessage } from './render-message';
import { t } from './translatable';

describe('renderI18nMessage (#1603)', () => {
  const translate = jest.fn<unknown, Parameters<MessageTranslator['translate']>>();
  const i18n: MessageTranslator = { translate };

  /** The args the translator was handed. */
  const handedArgs = () => translate.mock.calls[0][1].args;

  beforeEach(() => {
    translate.mockReset().mockReturnValue('text');
  });

  it('asks for the key in the language it was given, and answers the text', () => {
    translate.mockReturnValue('Langue introuvable');

    expect(renderI18nMessage(t('errors.language.not_found', { id: '42' }), i18n, 'fr')).toBe('Langue introuvable');
    expect(translate).toHaveBeenCalledWith('errors.language.not_found', { lang: 'fr', args: { id: '42' } });
  });

  it('hands the translator no dollar sign', () => {
    const args = { id: '$t(errors.game.not_found)', list: ['1', 'a $& $1 $$ b'], nested: { id: ['$t('] } };

    renderI18nMessage(t('errors.language.not_found', args), i18n, 'en');

    expect(handedArgs()).toEqual({
      id: '\uFDD0t(errors.game.not_found)',
      list: ['1', 'a \uFDD0& \uFDD01 \uFDD0\uFDD0 b'],
      nested: { id: ['\uFDD0t('] },
    });
    // The marker may be rendered again, for another reader, so it keeps its own args.
    expect(args).toEqual({ id: '$t(errors.game.not_found)', list: ['1', 'a $& $1 $$ b'], nested: { id: ['$t('] } });
  });

  it('puts every dollar sign back in the text', () => {
    translate.mockImplementation((_key, { args }) => `Language with id ${args?.['id']} not found`);

    expect(renderI18nMessage(t('errors.language.not_found', { id: 'a $& $1 $$ b' }), i18n, 'en')).toBe(
      'Language with id a $& $1 $$ b not found',
    );
  });

  it.each(['a \uFDD0 b', 'a \uFDD1 b', '\uFDD0$\uFDD1$', '$\uFDD1', '\uFDD1\uFDD0\uFDD1\uFDD1$\uFDD0\uFDD0'])(
    'shows the characters it uses for itself as written (case %#)',
    (id) => {
      translate.mockImplementation((_key, { args }) => `<${args?.['id']}${args?.['next']}>`);

      expect(renderI18nMessage(t('errors.language.not_found', { id, next: id }), i18n, 'en')).toBe(`<${id}${id}>`);
      expect(handedArgs()?.['id']).not.toContain('$');
    },
  );

  it('leaves numbers, null and a message without args alone', () => {
    const primitives = { big: 42n, count: 3, id: null, on: true, unset: undefined };

    renderI18nMessage(t('errors.language.not_found', primitives), i18n, 'en');
    expect(handedArgs()).toStrictEqual(primitives);

    translate.mockClear();
    renderI18nMessage(t('errors.language.not_found'), i18n, 'en');
    expect(handedArgs()).toBeUndefined();
  });

  it('hands over a value that is not a primitive, a list or plain data as its text', () => {
    class Labelled {
      toString(): string {
        return '$t(errors.game.not_found)';
      }
    }
    const at = new Date('2999-01-01T00:00:00.000Z');
    const labelOf = () => '$t(errors.game.not_found)';

    renderI18nMessage(
      t('errors.language.not_found', {
        at,
        boxed: new String('$t('),
        bytes: Buffer.from('a $& $1 $$ b'),
        error: new Error('$t(errors.game.not_found)'),
        labels: [new Labelled()],
        labelOf,
        url: new URL('https://bge.test/$t(errors.game.not_found)'),
      }),
      i18n,
      'en',
    );

    expect(handedArgs()).toEqual({
      at: String(at),
      boxed: '\uFDD0t(',
      bytes: 'a \uFDD0& \uFDD01 \uFDD0\uFDD0 b',
      error: 'Error: \uFDD0t(errors.game.not_found)',
      labels: ['\uFDD0t(errors.game.not_found)'],
      labelOf: expect.stringContaining('\uFDD0t(errors.game.not_found)'),
      url: 'https://bge.test/\uFDD0t(errors.game.not_found)',
    });
  });

  it('hands over an object literal that has its own text as that text', () => {
    const labelled = { toString: () => '$t(errors.game.not_found)' };
    const converted = { [Symbol.toPrimitive]: () => '$t(errors.game.not_found)' };

    renderI18nMessage(t('errors.language.not_found', { converted, labelled, list: [labelled] }), i18n, 'en');

    expect(handedArgs()).toEqual({
      converted: '\uFDD0t(errors.game.not_found)',
      labelled: '\uFDD0t(errors.game.not_found)',
      list: ['\uFDD0t(errors.game.not_found)'],
    });
  });

  it('copies plain data with a field that is only named toString', () => {
    const language = { id: '$t(', toString: 'text' };

    renderI18nMessage(t('errors.language.not_found', { language }), i18n, 'en');

    expect(handedArgs()).toEqual({ language: { id: '\uFDD0t(', toString: 'text' } });
  });

  it('copies plain data that has no prototype', () => {
    const language = Object.assign(Object.create(null), { id: '$t(' });

    renderI18nMessage(t('errors.language.not_found', { language }), i18n, 'en');

    expect(handedArgs()).toEqual({ language: { id: '\uFDD0t(' } });
  });

  it('copies the args under their names only, which are all a message can show', () => {
    renderI18nMessage(t('errors.language.not_found', { id: '$t(', [Symbol('unnamed')]: '$t(' }), i18n, 'en');

    expect(Reflect.ownKeys(handedArgs() ?? {})).toEqual(['id']);
    expect(handedArgs()).toEqual({ id: '\uFDD0t(' });
  });

  it('renders a marker whose args refer to themselves', () => {
    const args: Record<string, unknown> = { id: '$t(' };
    args['self'] = args;

    expect(renderI18nMessage(t('errors.language.not_found', args), i18n, 'en')).toBe('text');
    expect(handedArgs()?.['id']).toBe('\uFDD0t(');
    expect(handedArgs()?.['self']).toBe(handedArgs());
  });

  describe('a marker inside the args (#1603)', () => {
    /** A catalog that answers each key with its args as text, so nesting shows in the result. */
    const answerWithArgs = () =>
      translate.mockImplementation((key, { args }) => `${key}(${Object.values(args ?? {}).join(',')})`);

    it('renders it first, in the same language, and hands the translator its text', () => {
      answerWithArgs();

      const text = renderI18nMessage(
        t('errors.language.not_found', { id: t('errors.game.not_found', { id: '7' }) }),
        i18n,
        'fr',
      );

      expect(translate).toHaveBeenNthCalledWith(1, 'errors.game.not_found', { lang: 'fr', args: { id: '7' } });
      expect(translate).toHaveBeenNthCalledWith(2, 'errors.language.not_found', {
        lang: 'fr',
        args: { id: 'errors.game.not_found(7)' },
      });
      expect(text).toBe('errors.language.not_found(errors.game.not_found(7))');
    });

    it('renders one that came back from JSON as plain data', () => {
      answerWithArgs();
      const rehydrated: unknown = JSON.parse(JSON.stringify(t('errors.game.not_found', { id: '7' })));

      expect(renderI18nMessage(t('errors.language.not_found', { id: rehydrated }), i18n, 'en')).toBe(
        'errors.language.not_found(errors.game.not_found(7))',
      );
    });

    it('shows a dollar sign in its text, and in its own args, as written', () => {
      translate.mockImplementation((_key, { args }) => `<${args?.['id']}>`);

      const text = renderI18nMessage(
        t('errors.language.not_found', { id: t('errors.game.not_found', { id: '$t(errors.game.not_found) $& $$' }) }),
        i18n,
        'en',
      );

      expect(translate.mock.calls[0][1].args).toEqual({ id: '\uFDD0t(errors.game.not_found) \uFDD0& \uFDD0\uFDD0' });
      expect(translate.mock.calls[1][1].args).toEqual({ id: '<\uFDD0t(errors.game.not_found) \uFDD0& \uFDD0\uFDD0>' });
      expect(text).toBe('<<$t(errors.game.not_found) $& $$>>');
    });

    it('does not render a marker two levels down, and does not throw on it', () => {
      answerWithArgs();
      const inner: unknown = JSON.parse(JSON.stringify(t('errors.game.not_found', { id: '$7' })));

      expect(() =>
        renderI18nMessage(
          t('errors.language.not_found', { id: t('errors.game.not_found', { id: inner, other: { id: inner } }) }),
          i18n,
          'en',
        ),
      ).not.toThrow();

      // Only the outer message and the one marker in it are rendered; the inner one is data.
      expect(translate).toHaveBeenCalledTimes(2);
      const asData = { __i18nMessage: true, key: 'errors.game.not_found', args: { id: '\uFDD07' } };
      expect(translate.mock.calls[0][1].args).toEqual({ id: asData, other: { id: asData } });
    });

    it('renders a marker whose args refer to themselves, beside a nested marker', () => {
      answerWithArgs();
      const args: Record<string, unknown> = { id: t('errors.game.not_found', { id: '7' }) };
      args['self'] = args;

      renderI18nMessage(t('errors.language.not_found', args), i18n, 'en');

      const handed = translate.mock.calls[1][1].args;
      expect(handed?.['id']).toBe('errors.game.not_found(7)');
      expect(handed?.['self']).toBe(handed);
    });

    it.each([
      ['live', (args: Record<string, unknown>) => t('errors.game.not_found', args)],
      ['plain data', (args: Record<string, unknown>) => ({ __i18nMessage: true, key: 'errors.game.not_found', args })],
    ])('renders a nested marker whose args hold that same marker once (%s)', (_, markerWith) => {
      answerWithArgs();
      const args: Record<string, unknown> = { id: '7' };
      const nested = markerWith(args);
      args['self'] = nested;

      expect(renderI18nMessage(t('errors.language.not_found', { id: nested }), i18n, 'en')).toBe(
        'errors.language.not_found(errors.game.not_found(7,[object Object]))',
      );
      // Once for the nested marker, whose own `self` is an object like any other, and once for the message.
      expect(translate).toHaveBeenCalledTimes(2);
    });

    it('lets a nested render failure through', () => {
      const failure = new Error('no transformer named "x"');
      translate.mockImplementation(() => {
        throw failure;
      });

      expect(() =>
        renderI18nMessage(t('errors.language.not_found', { id: t('errors.game.not_found') }), i18n, 'en'),
      ).toThrow(failure);
    });
  });

  it('answers the key when the catalog holds no text there', () => {
    translate.mockReturnValue({});

    expect(renderI18nMessage(t('errors.language.not_found', { id: '42' }), i18n, 'en')).toBe(
      'errors.language.not_found',
    );
  });

  it('lets a render failure through', () => {
    const failure = new Error('no transformer named "x"');
    translate.mockImplementation(() => {
      throw failure;
    });

    expect(() => renderI18nMessage(t('errors.language.not_found', { id: '42' }), i18n, 'en')).toThrow(failure);
  });
});
