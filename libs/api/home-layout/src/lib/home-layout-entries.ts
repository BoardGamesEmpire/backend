import type { I18nMessage } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { isPlainJsonObject, PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { Http } from '@status/codes';
import { isDeepStrictEqual } from 'node:util';
import {
  HOME_LAYOUT_MAX_ENTRIES,
  HOME_SECTION_ID_MAX_LENGTH,
  HOME_SECTION_SETTINGS_MAX_BYTES,
  HomeLayoutErrorCode,
} from './home-layout.constants';

/**
 * One entry of a home layout (#1830): which home section, whether the user
 * hid it, and the home section's own settings, if it has any.
 */
export interface HomeLayoutEntry {
  readonly hidden: boolean;
  readonly id: string;
  readonly settings?: Record<string, unknown>;
}

/** A home section's name within its family, and a plugin home section's key: `core.<name>`, `plugin.<slug>.<key>`. */
const HOME_SECTION_NAME = '[a-z][a-z0-9_-]*';

/**
 * Which ids a home section may have (#1830): the app's own, `core.<name>`, or
 * a plugin's, `plugin.<slug>.<key>`, where the slug is the plugin's manifest
 * slug. The slug, not the plugin's database id, so a reinstalled plugin's
 * home section comes back where the user put it. A slug has exactly one dot
 * and a key has none, so the id still splits cleanly (#1102).
 */
const HOME_SECTION_ID_PATTERN = new RegExp(
  `^(?:core\\.${HOME_SECTION_NAME}|plugin\\.${PLUGIN_SLUG_PATTERN.source.slice(1, -1)}\\.${HOME_SECTION_NAME})$`,
);

/** The 400 a home layout is refused with. `index` counts from 0, and the message says the 1-based position. */
function refused(
  code: HomeLayoutErrorCode,
  message: I18nMessage,
  fields: Record<string, unknown> = {},
): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, code, message, { fields });
}

/**
 * Checks a home layout as a client sent it and returns its entries, each
 * normalized to `{ id, hidden, settings? }` (#1830). Throws a 400 with a
 * stable code for the first problem it finds.
 *
 * Only the shape is checked. The server can't know which of the app's own
 * home sections a client has, and a plugin's home section is kept whether or
 * not the plugin is installed, so a home section that can't be drawn keeps
 * its place for when it can be again.
 *
 * Every value is read as sent, never converted: `hidden: "false"` is refused,
 * not read as true.
 *
 * `whose` picks the advice an empty layout is refused with: removing a
 * user's own layout follows the default, and removing the default goes back
 * to the app's built-in order.
 */
export function parseHomeLayoutEntries(raw: unknown, whose: 'default' | 'own'): HomeLayoutEntry[] {
  if (!Array.isArray(raw)) {
    throw refused(HomeLayoutErrorCode.InvalidEntry, t('errors.home_layout.not_a_list'));
  }

  if (raw.length === 0) {
    throw refused(
      HomeLayoutErrorCode.Empty,
      whose === 'own' ? t('errors.home_layout.empty') : t('errors.home_layout.default_empty'),
    );
  }

  if (raw.length > HOME_LAYOUT_MAX_ENTRIES) {
    throw refused(
      HomeLayoutErrorCode.TooManyEntries,
      t('errors.home_layout.too_many_entries', { max: HOME_LAYOUT_MAX_ENTRIES }),
      { max: HOME_LAYOUT_MAX_ENTRIES },
    );
  }

  const seen = new Set<string>();

  return raw.map((candidate: unknown, index): HomeLayoutEntry => {
    const position = index + 1;
    const invalidEntry = () =>
      refused(HomeLayoutErrorCode.InvalidEntry, t('errors.home_layout.invalid_entry', { position }), { index });

    if (!isPlainJsonObject(candidate) || typeof candidate['id'] !== 'string') {
      throw invalidEntry();
    }

    const id = candidate['id'];

    if (id.length > HOME_SECTION_ID_MAX_LENGTH) {
      throw refused(
        HomeLayoutErrorCode.IdTooLong,
        t('errors.home_layout.id_too_long', { position, max: HOME_SECTION_ID_MAX_LENGTH }),
        { index, max: HOME_SECTION_ID_MAX_LENGTH },
      );
    }

    if (!HOME_SECTION_ID_PATTERN.test(id)) {
      throw refused(HomeLayoutErrorCode.InvalidId, t('errors.home_layout.invalid_id', { position, id }), {
        index,
        id,
      });
    }

    if (seen.has(id)) {
      throw refused(HomeLayoutErrorCode.DuplicateId, t('errors.home_layout.duplicate_id', { id }), { index, id });
    }

    seen.add(id);

    const hidden = candidate['hidden'];
    if (typeof hidden !== 'boolean') {
      throw invalidEntry();
    }

    const settings = candidate['settings'];
    if (settings === undefined) {
      return { id, hidden };
    }

    if (!isPlainJsonObject(settings) || holdsUnstorableValue(settings)) {
      throw invalidEntry();
    }

    // JSON's own text of the settings: what is stored and read back, -0 as 0 (#1830).
    const text = JSON.stringify(settings);

    if (Buffer.byteLength(text, 'utf8') > HOME_SECTION_SETTINGS_MAX_BYTES) {
      throw refused(
        HomeLayoutErrorCode.SettingsTooLarge,
        t('errors.home_layout.settings_too_large', { position, max: HOME_SECTION_SETTINGS_MAX_BYTES }),
        { index, max: HOME_SECTION_SETTINGS_MAX_BYTES },
      );
    }

    // As stored, so a retried save compares equal to the layout it saved
    // (#1830). Parsing an object's own JSON text always gives an object.
    const stored: unknown = JSON.parse(text);
    if (!isPlainJsonObject(stored)) {
      throw invalidEntry();
    }

    return { id, hidden, settings: stored };
  });
}

const NUL = '\u0000';
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Whether a string holds a character Postgres `jsonb` refuses: NUL or half a surrogate pair (#1830). */
function isUnstorableText(text: string): boolean {
  return text.includes(NUL) || LONE_SURROGATE.test(text);
}

/**
 * Whether a parsed value holds anything JSON or Postgres `jsonb` cannot store
 * as sent (#1830): a non-finite number (`1e400` parses to Infinity), a NUL
 * character, or an unpaired UTF-16 surrogate in any string value or object key.
 */
function holdsUnstorableValue(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }

  if (typeof value === 'string') {
    return isUnstorableText(value);
  }

  if (Array.isArray(value)) {
    return value.some(holdsUnstorableValue);
  }

  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([key, nested]) => isUnstorableText(key) || holdsUnstorableValue(nested));
  }

  return false;
}

/** An entry with exactly the keys it holds, so a missing `settings` and an absent one compare alike. */
function normalized(entry: HomeLayoutEntry): HomeLayoutEntry {
  return entry.settings === undefined
    ? { id: entry.id, hidden: entry.hidden }
    : { id: entry.id, hidden: entry.hidden, settings: entry.settings };
}

/**
 * Whether two home layouts hold the same entries, in the same order, with
 * equal settings (#1830). Compared by value: Postgres stores JSON as `jsonb`,
 * which reorders keys, so a layout read back never matches its text as sent.
 */
export function layoutEntriesEqual(a: readonly HomeLayoutEntry[], b: readonly HomeLayoutEntry[]): boolean {
  return isDeepStrictEqual(a.map(normalized), b.map(normalized));
}
