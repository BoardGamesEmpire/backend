/**
 * IETF BCP 47 language-tag utilities built on Node's full-ICU `Intl`
 * primitives — canonicalization, subtag decomposition, likely-subtag
 * maximization, RFC 4647 lookup/filtering, and display names.
 *
 * Canonical tags (as returned by `canonicalizeTag`) are the system's
 * preferred language identifiers: they key the LanguageTag table and appear
 * in public API payloads. All matching here is case-insensitive; storage is
 * always canonical case ("zh-Hant", "en-US").
 */

/**
 * The longest language tag a request may send: 35 characters, the length
 * RFC 5646 (section 4.4.1) asks every language tag reader to support. Cap a
 * tag from a request body before `canonicalizeTag` reads it, since the time
 * that takes grows with the square of the tag's length.
 */
export const LANGUAGE_TAG_MAX_LENGTH = 35;

export interface ParsedTag {
  /** Primary language subtag, lowercase: "zh", "en", "cmn". */
  language: string;

  /** ISO 3166-1 alpha-2 / UN M49 region subtag, when present: "US", "419". */
  region?: string;

  /** ISO 15924 script subtag in title case, when present: "Hant". */
  script?: string;

  /** Full canonical tag: "zh-Hant", "en-US". */
  tag: string;
}

/**
 * Canonicalize a BCP 47 language tag: case normalization and deprecated-tag
 * replacement, per Intl.getCanonicalLocales.
 *
 * Returns null for syntactically invalid input — and for tags whose primary
 * language subtag is not 2–3 letters. BCP 47 syntax technically allows 4–8
 * letter primary subtags, but none are registered for real languages, while
 * free-text display names ("English", "Klingon") happen to parse as valid
 * 4–8 letter subtags. Rejecting them keeps auto-added vocabulary honest.
 */
export function canonicalizeTag(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }

  let canonical: string;
  try {
    const [first] = Intl.getCanonicalLocales(trimmed);
    if (!first) {
      return null;
    }

    canonical = first;
  } catch {
    return null;
  }

  const primary = canonical.split('-')[0];
  if (!/^[a-z]{2,3}$/i.test(primary)) {
    return null;
  }

  return canonical;
}

/**
 * Canonicalize and decompose a tag into its language/script/region subtags.
 * Only explicit subtags are reported — use `maximizeTag` for likely subtags.
 */
export function parseTag(value: string | null | undefined): ParsedTag | null {
  const tag = canonicalizeTag(value);
  if (!tag) {
    return null;
  }

  const locale = new Intl.Locale(tag);
  return {
    tag,
    language: locale.language,
    script: locale.script,
    region: locale.region,
  };
}

/**
 * Canonicalize and expand a tag with its likely subtags (CLDR):
 * "zh" → { language: "zh", script: "Hans", region: "CN" }.
 */
export function maximizeTag(value: string | null | undefined): ParsedTag | null {
  const tag = canonicalizeTag(value);
  if (!tag) {
    return null;
  }

  const maximized = new Intl.Locale(tag).maximize();
  return {
    tag: maximized.toString(),
    language: maximized.language,
    script: maximized.script,
    region: maximized.region,
  };
}

/**
 * RFC 4647 §3.4 lookup: resolve a prioritized list of ranges to the single
 * best-matching available tag by progressively truncating each range from
 * the right ("zh-Hant-TW" → "zh-Hant" → "zh") before moving to the next
 * range. Returns the available tag in its original casing, or undefined.
 *
 * A range that `canonicalizeTag` rejects is skipped, not truncated: cut back
 * from the right, a malformed range such as "de-@@" would otherwise match
 * "de" and let a bad Accept-Language range choose a catalog (#1406).
 */
export function lookupTag(ranges: readonly string[], available: Iterable<string>): string | undefined {
  const byLower = new Map<string, string>();
  for (const tag of available) {
    byLower.set(tag.toLowerCase(), tag);
  }

  for (const range of ranges) {
    const canonical = canonicalizeTag(range);
    if (!canonical) {
      continue;
    }

    let candidate = canonical.toLowerCase();

    while (candidate) {
      const match = byLower.get(candidate);
      if (match) {
        return match;
      }

      candidate = truncateRange(candidate);
    }
  }

  return undefined;
}

/**
 * The shorter forms RFC 4647 §3.4 truncation gives a tag, longest first and
 * without the tag itself: "zh-Hant-TW" → ["zh-Hant", "zh"].
 */
export function shorterTags(tag: string): string[] {
  const shorter: string[] = [];

  for (let candidate = truncateRange(tag); candidate; candidate = truncateRange(candidate)) {
    shorter.push(candidate);
  }

  return shorter;
}

/**
 * Drop the last subtag; per RFC 4647, any now-trailing single-character
 * subtags (an extension singleton, or a private use one) are dropped along
 * with it: "en-x-a-b" → "en", since "en-x" is no tag (#39).
 */
function truncateRange(range: string): string {
  const subtags = range.split('-');
  subtags.pop();

  while (subtags.length > 0 && subtags[subtags.length - 1].length === 1) {
    subtags.pop();
  }

  return subtags.join('-');
}

/**
 * Resolve a caller's prioritized locale ranges (an Accept-Language list, a
 * user's stored preference tag, etc.) to the message catalog we actually
 * ship, falling back to `fallback` when none match.
 *
 * `supported` is the set of `systemSupported` LanguageTag.tag values; each is
 * 1:1 with a catalog folder name (see docs/i18n/locale-key-strategy.md).
 * Matching is RFC 4647 §3.4 lookup via `lookupTag` ("en-US" resolves to "en").
 *
 * On a match the result is one of `supported` — a canonical tag and a catalog
 * folder name. When nothing matches, `fallback` is returned verbatim (never
 * canonicalized); the caller is responsible for supplying a `fallback` that is
 * itself a supported canonical tag / catalog folder (in practice `en`).
 */
export function resolveCatalogLocale(
  requested: readonly string[],
  supported: Iterable<string>,
  fallback: string,
): string {
  return lookupTag(requested, supported) ?? fallback;
}

/**
 * Parse an `Accept-Language` header value into a prioritized list of language
 * ranges, ready for `lookupTag`/`resolveCatalogLocale`: sorted by descending
 * quality (ties keep header order — `Array.prototype.sort` is stable since
 * ES2019), with `q=0` ranges ("not acceptable") dropped.
 *
 * Deliberately forgiving, per the robustness principle: a malformed quality
 * value counts as `q=1`, empty items are skipped, and the `*` wildcard is
 * passed through (`lookupTag` skips it as a non-tag, which lands on the
 * caller's fallback — the correct outcome for "anything is fine").
 * Returns `[]` for a missing/empty header.
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (!header?.trim()) {
    return [];
  }

  return header
    .split(',')
    .map((item) => {
      const [range, ...params] = item.trim().split(';');
      const qParam = params
        .map((param) => param.trim().toLowerCase())
        .find((param) => param.startsWith('q='))
        ?.slice(2);

      const parsed = qParam === undefined ? 1 : Number.parseFloat(qParam);
      const q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 1;

      return { range: range.trim(), q };
    })
    .filter(({ range, q }) => range.length > 0 && q > 0)
    .sort((a, b) => b.q - a.q)
    .map(({ range }) => range);
}

/**
 * RFC 4647 §3.3.1 basic filtering: all available tags that match the range —
 * equal to it, or extending it at a subtag boundary. "zh" matches "zh",
 * "zh-Hant", "zh-Hant-TW"; it does not match "zho". "*" matches everything.
 */
export function filterTags(range: string, available: Iterable<string>): string[] {
  const normalized = range.trim().toLowerCase();
  if (!normalized) {
    return [];
  }

  const all = [...available];
  if (normalized === '*') {
    return all;
  }

  const prefix = `${normalized}-`;
  return all.filter((tag) => {
    const lower = tag.toLowerCase();
    return lower === normalized || lower.startsWith(prefix);
  });
}

/**
 * English (or `displayLocale`-localized) display name for a tag, in CLDR
 * "standard" style: "en-US" → "English (United States)". Returns null when
 * the tag is invalid or ICU has no name for it.
 */
export function displayName(value: string | null | undefined, displayLocale = 'en'): string | null {
  const tag = canonicalizeTag(value);
  if (!tag) {
    return null;
  }

  try {
    const name = new Intl.DisplayNames([displayLocale], {
      type: 'language',
      languageDisplay: 'standard',
      fallback: 'none',
    }).of(tag);

    return name ?? null;
  } catch {
    return null;
  }
}

/**
 * Display name of a tag in its own language: "de-DE" → "Deutsch (Deutschland)".
 */
export function nativeDisplayName(value: string | null | undefined): string | null {
  const tag = canonicalizeTag(value);
  if (!tag) {
    return null;
  }

  return displayName(tag, tag);
}

/**
 * Normalization key for display-name matching (BGG-style free-text values):
 * trimmed, whitespace-collapsed, lowercased. Not a linguistic normalization —
 * just enough to make "  Czech " and "czech" compare equal.
 */
export function nameKey(name: string | null | undefined): string | null {
  const key = name?.trim().replace(/\s+/g, ' ').toLowerCase();
  return key || null;
}
