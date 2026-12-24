import { t } from '@bge/i18n-core';
import { resolveMarkers } from './resolve-markers';

describe('resolveMarkers (#1173)', () => {
  const i18n = { translate: (key: string, { lang }: { lang: string }) => `${lang}:${key}` };
  const marker = t('errors.game.not_found');
  const text = 'de:errors.game.not_found';

  /** `value` wrapped in `levels` single-field objects. */
  const nested = (value: unknown, levels: number): unknown => (levels === 0 ? value : { a: nested(value, levels - 1) });

  it('renders a bare marker, and markers inside lists and objects', () => {
    expect(resolveMarkers(marker, i18n, 'de')).toBe(text);
    expect(resolveMarkers({ list: [{ message: marker }], other: 1 }, i18n, 'de')).toEqual({
      list: [{ message: text }],
      other: 1,
    });
  });

  it('answers the value itself when it holds no marker', () => {
    const value = { list: [{ message: 'plain' }], when: new Date(0), none: null };

    expect(resolveMarkers(value, i18n, 'de')).toBe(value);
  });

  it('copies only what holds a marker, and leaves the input as it was', () => {
    const untouched = { message: 'plain' };
    const value = [untouched, { message: marker }];

    const resolved = resolveMarkers(value, i18n, 'de') as unknown[];

    expect(resolved[0]).toBe(untouched);
    expect(resolved[1]).toEqual({ message: text });
    expect(value[1]?.message).toBe(marker);
  });

  it('looks inside no class instance', () => {
    class Holder {
      readonly message = marker;
    }

    const value = { holder: new Holder() };

    expect(resolveMarkers(value, i18n, 'de')).toBe(value);
  });

  it('looks eight levels down and no further, so a cyclic value ends', () => {
    const tooDeep = nested(marker, 9);

    expect(resolveMarkers(nested(marker, 8), i18n, 'de')).toEqual(nested(text, 8));
    expect(resolveMarkers(tooDeep, i18n, 'de')).toBe(tooDeep);
  });
});
