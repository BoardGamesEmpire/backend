import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { I18N_CATALOG_DIR } from './catalog';

interface CatalogText {
  /** Its file and key, for a failure to name. */
  at: string;

  text: string;
}

/** Every text in one catalog value, however deep. */
function textsIn(value: unknown, at: string): CatalogText[] {
  if (typeof value === 'string') {
    return [{ at, text: value }];
  }

  return value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, nested]) => textsIn(nested, `${at}.${key}`))
    : [];
}

/** Every text in the catalog files, or in each locale's `fileName` alone. */
function catalogTexts(fileName?: string): CatalogText[] {
  return readdirSync(I18N_CATALOG_DIR, { encoding: 'utf8', recursive: true })
    .filter((name) => (fileName ? path.basename(name) === fileName : name.endsWith('.json')))
    .flatMap((name) => textsIn(JSON.parse(readFileSync(path.join(I18N_CATALOG_DIR, name), 'utf8')), name));
}

describe('the catalogs', () => {
  // `renderI18nMessage` hands nestjs-i18n args with a stand-in for each dollar
  // sign, so text put into a message appears as written. A template's own `$`
  // beside an arg is the one case the stand-ins can't cover, so no template has
  // one (#1603). Nor has any a stand-in, which would show as a dollar sign, or
  // the character that escapes one.
  it('no catalog text holds a dollar sign or a stand-in', () => {
    const texts = catalogTexts();

    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter(({ text }) => /[$\uFDD0\uFDD1]/.test(text))).toEqual([]);
  });

  // Validation messages are rendered by nestjs-i18n itself and show only the
  // field and its constraints (#1603). So with those two taken out, no brace is
  // left in a text.
  it('no validation text names anything but the field and its constraints', () => {
    const texts = catalogTexts('validation.json');

    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter(({ text }) => /[{}]/.test(text.replaceAll(/\{(?:property|constraints\.\d+)\}/g, '')))).toEqual(
      [],
    );
  });
});
