/** One whole emoji that Unicode recommends for general interchange. */
const RGI_EMOJI = /^\p{RGI_Emoji}$/v;
const SKIN_TONE = /^\p{Emoji_Modifier}$/u;

/**
 * What emoji are built from and isn't one alone: a skin tone, a hair style, a
 * digit of a keycap, a regional indicator.
 */
const COMPONENT = /^\p{Emoji_Component}$/u;

/**
 * The longest input looked at, in UTF-16 units. The longest emoji is 15, so
 * anything longer is refused before it is taken apart.
 */
const MAX_EMOJI_INPUT_LENGTH = 64;

/**
 * The one form an emoji is stored and compared in, or null when `raw` isn't a
 * single emoji (#1548). A client may spell one emoji several ways, `❤` and `❤️`
 * among them, so every spelling is brought to Unicode's fully qualified form:
 * U+FE0F after a character that would otherwise show as text, and none before a
 * skin tone.
 *
 * Which emoji exist follows the Unicode data of the Node version the server
 * runs on, so an emoji newer than that is refused.
 */
export function canonicalEmoji(raw: string): string | null {
  if (raw.length > MAX_EMOJI_INPUT_LENGTH) {
    return null;
  }

  const points = [...raw.replace(/[\uFE0E\uFE0F]/gu, '')];
  const full = points
    .map((point, index) => {
      const next = points[index + 1];
      const showsAsText =
        /^\p{Emoji}$/u.test(point) && !/^\p{Emoji_Presentation}$/u.test(point) && !COMPONENT.test(point);
      const toned = next !== undefined && SKIN_TONE.test(next);

      return (showsAsText && !toned) || next === '\u20E3' ? `${point}\uFE0F` : point;
    })
    .join('');

  return RGI_EMOJI.test(full) && !COMPONENT.test(full) ? full : null;
}
