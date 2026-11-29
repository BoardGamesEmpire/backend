import type { I18nPath } from './generated/i18n.generated';
import type { I18nMessage } from './translatable';

/**
 * Stands in for `$` in a message's args while nestjs-i18n renders it. U+FDD0 is
 * a Unicode noncharacter, set aside for a program's own use and not expected in
 * text. One that is there shows as `$`.
 */
const DOLLAR_STAND_IN = '\uFDD0';

/**
 * What renders a catalog key. `I18nService<I18nTranslations>` is one as it is;
 * it is typed structurally so this lib doesn't load nestjs-i18n.
 */
export interface MessageTranslator {
  translate(key: I18nPath, options: { args?: Record<string, unknown>; lang: string }): unknown;
}

/**
 * A `t()` marker as text in `lang`, where text put into the message appears as
 * written (#1603). Render markers through this, not through `translate` itself:
 * nestjs-i18n fills in the args first and reads `$t(…)` references after, so it
 * is handed args with no `$`, and each one goes back into the rendered text.
 *
 * The answer is the marker's key when the catalog holds no text there. A
 * catalog entry that cannot render throws, as `translate` does: each edge
 * decides what its reader gets instead.
 */
export function renderI18nMessage(marker: I18nMessage, i18n: MessageTranslator, lang: string): string {
  const text = i18n.translate(marker.key, { lang, args: marker.args && withStandIns(marker.args) });

  return typeof text === 'string' ? text.replaceAll(DOLLAR_STAND_IN, '$') : marker.key;
}

/**
 * A copy of a message's args, or of plain data inside them, with
 * {@link DOLLAR_STAND_IN} for every `$` in its values. Only string keys are
 * copied, the ones a template can name. `copies` holds each copy by its
 * original, so args that refer to themselves are copied once and still do.
 */
function withStandIns(record: Record<string, unknown>, copies = new Map<unknown, unknown>()): Record<string, unknown> {
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(record));
  copies.set(record, copy);
  for (const name of Object.keys(copy)) {
    copy[name] = valueWithStandIns(copy[name], copies);
  }

  return copy;
}

/**
 * One arg, as the translator is handed it. Text gets stand-ins, and a list or
 * plain data is copied with them inside. A number, boolean or other primitive
 * stays as it is, so `count` still selects a plural. Anything else (a `URL`, a
 * `Date`, an `Error`, a function) is handed over as its text, `String(value)`,
 * which gets stand-ins too.
 */
function valueWithStandIns(value: unknown, copies: Map<unknown, unknown>): unknown {
  if (typeof value === 'string') {
    return textWithStandIns(value);
  }

  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return value;
  }

  if (copies.has(value)) {
    return copies.get(value);
  }

  if (Array.isArray(value)) {
    const copy: unknown[] = [...value];
    copies.set(value, copy);
    for (const [index, item] of copy.entries()) {
      copy[index] = valueWithStandIns(item, copies);
    }

    return copy;
  }

  return isPlainObject(value) ? withStandIns(value, copies) : textWithStandIns(String(value));
}

function textWithStandIns(text: string): string {
  return text.replaceAll('$', DOLLAR_STAND_IN);
}

/** Plain data only: no `Date` or other class instance, which is handed over as its text. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
