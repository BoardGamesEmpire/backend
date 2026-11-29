import type { I18nPath } from './generated/i18n.generated';
import type { I18nMessage } from './translatable';
import { isI18nMessage } from './translatable';

/**
 * Stands in for `$` in a message's args while nestjs-i18n renders it. U+FDD0 is
 * a Unicode noncharacter, set aside for a program's own use and not expected in
 * text. One that is there is handed over behind {@link STAND_IN_ESCAPE}, so it
 * shows as written too.
 */
const DOLLAR_STAND_IN = '\uFDD0';

/** Marks the stand-in or the escape after it as the text's own character. */
const STAND_IN_ESCAPE = '\uFDD1';

/** Both characters above, in text that has no stand-ins yet. */
const OWN_CHARACTERS = /[\uFDD0\uFDD1]/g;

/** An escaped character, or else a stand-in, in text that has stand-ins. */
const STAND_INS = /\uFDD1([\uFDD0\uFDD1])|\uFDD0/g;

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
 * An arg may itself be a marker (a game's name with its subtitle is one phrase
 * inside another). It is rendered first, in the same `lang`, and its text goes
 * into the outer message like any other text. That is one level: the args of a
 * nested marker are not searched for markers, so one further down isn't rendered
 * and is treated as any other object in the args.
 *
 * The answer is the marker's key when the catalog holds no text there. A
 * catalog entry that cannot render throws, as `translate` does, a nested one
 * included: each edge decides what its reader gets instead.
 */
export function renderI18nMessage(marker: I18nMessage, i18n: MessageTranslator, lang: string): string {
  return render(marker, i18n, lang, true);
}

/** `searchArgs` is whether markers among this message's args are rendered (#1603). */
function render(marker: I18nMessage, i18n: MessageTranslator, lang: string, searchArgs: boolean): string {
  const renderNested = searchArgs ? (nested: I18nMessage) => render(nested, i18n, lang, false) : undefined;
  const args = marker.args && withStandIns(marker.args, new Map(), renderNested);
  const text = i18n.translate(marker.key, { lang, args });

  return typeof text === 'string' ? textAsWritten(text) : marker.key;
}

/**
 * A copy of a message's args, or of plain data inside them, with
 * {@link DOLLAR_STAND_IN} for every `$` in its values. Only string keys are
 * copied, the ones a template can name. `copies` holds each copy by its
 * original, so args that refer to themselves are copied once and still do.
 * With `renderNested`, a marker among `record`'s own values is replaced by its
 * rendered text, which gets stand-ins like any text; it is not passed on to the
 * plain data inside, so that is as far as markers are looked for (#1603).
 */
function withStandIns(
  record: Record<string, unknown>,
  copies: Map<unknown, unknown>,
  renderNested?: (marker: I18nMessage) => string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(record));
  copies.set(record, copy);
  for (const name of Object.keys(copy)) {
    const value = copy[name];
    copy[name] =
      renderNested && isI18nMessage(value) ? textWithStandIns(renderNested(value)) : valueWithStandIns(value, copies);
  }

  return copy;
}

/**
 * One arg, as the translator is handed it. Text gets stand-ins, and a list or
 * plain data is copied with them inside. A number, boolean or other primitive
 * stays as it is, so `count` still selects a plural. Anything else (a `URL`, a
 * `Date`, an `Error`, a function, an object literal with its own `toString`) is
 * handed over as its text, `String(value)`, which gets stand-ins too.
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

  return isPlainData(value) ? withStandIns(value, copies) : textWithStandIns(String(value));
}

function textWithStandIns(text: string): string {
  return text.replaceAll(OWN_CHARACTERS, `${STAND_IN_ESCAPE}$&`).replaceAll('$', DOLLAR_STAND_IN);
}

/** Undoes {@link textWithStandIns}. */
function textAsWritten(text: string): string {
  return text.replaceAll(STAND_INS, (_match, own?: string) => own ?? '$');
}

/**
 * Plain data only: no `Date` or other class instance, and no object literal that
 * has its own text. Those are handed over as their text. A copy of one could
 * not be converted to text, its `toString` being text itself by then.
 */
function isPlainData(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && !hasOwnText(value);
}

/** Whether an object literal defines how it converts to text. A field only named `toString` does not. */
function hasOwnText(value: object): boolean {
  return (
    (Object.hasOwn(value, 'toString') && typeof value.toString === 'function') ||
    (Symbol.toPrimitive in value && typeof value[Symbol.toPrimitive] === 'function')
  );
}
