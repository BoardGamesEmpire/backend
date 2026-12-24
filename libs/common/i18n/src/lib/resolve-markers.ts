import type { MessageTranslator } from '@bge/i18n-core';
import { isI18nMessage } from '@bge/i18n-core';
import { renderMarkerOrKey } from './render-marker';

/**
 * Bounds the walk for deep or cyclic data. Response bodies nest far shallower
 * than this; a marker below it is sent as it is rather than risking an
 * unbounded walk.
 */
const MAX_DEPTH = 8;

/**
 * Replaces each `t()` marker in plain data with its text in `lang`, at most
 * {@link MAX_DEPTH} levels down; returns `value` itself when it holds none.
 * A success body and an error body's fields are both read through it (#1173).
 *
 * Descends plain objects and lists only, never a `Date` or another class
 * instance. A container is copied only once one of its own children changes,
 * so data with no marker, a large list response included, allocates nothing.
 * Never throws: a marker that can't render becomes its key, since a throw here
 * would turn a request that succeeded into a 500.
 */
export function resolveMarkers(value: unknown, i18n: MessageTranslator, lang: string): unknown {
  return resolve(value, i18n, lang, 0);
}

function resolve(value: unknown, i18n: MessageTranslator, lang: string, depth: number): unknown {
  if (isI18nMessage(value)) {
    return renderMarkerOrKey(value, i18n, lang);
  }

  if (depth >= MAX_DEPTH) {
    return value;
  }

  if (Array.isArray(value)) {
    let clone: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const resolved = resolve(value[i], i18n, lang, depth + 1);
      if (resolved !== value[i]) {
        (clone ??= value.slice())[i] = resolved;
      }
    }

    return clone ?? value;
  }

  if (isPlainObject(value)) {
    let clone: Record<string, unknown> | undefined;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        continue;
      }

      const resolved = resolve(value[key], i18n, lang, depth + 1);
      if (resolved !== value[key]) {
        (clone ??= { ...value })[key] = resolved;
      }
    }

    return clone ?? value;
  }

  return value;
}

/** Plain data object only — excludes `Date`, class instances, and `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
