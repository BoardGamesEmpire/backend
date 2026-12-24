const HALF_CHARACTER_AT_END = /[\uD800-\uDBFF]$/;

/**
 * `text` cut to at most `maxLength` UTF-16 units (#1173). An emoji takes two of
 * them, so a plain `slice` can keep half of one, which a client can't show. The
 * cut moves before it instead.
 */
export function cutText(text: string, maxLength: number): string {
  return text.length > maxLength ? text.slice(0, maxLength).replace(HALF_CHARACTER_AT_END, '') : text;
}
