/**
 * Normalizes a display name to a lowercase, hyphenated slug suitable for
 * use as a unique key on Mechanic, Category, Family, and Platform records.
 *
 * Steps:
 *  1. NFD decompose → strip combining Latin diacritics (café → cafe), then
 *     compose again, so a kana or Hangul syllable stays one character
 *  2. Lowercase
 *  3. Remove anything that isn't a letter, mark or number, of any script, or
 *     whitespace/hyphen
 *  4. Collapse runs of whitespace to a single hyphen
 *
 * A name of no letter, mark or number, such as one of symbols only, keeps its
 * symbols instead, so it never slugs to '' and takes another such name's
 * record (#1395). Only a blank name slugs to ''.
 *
 * Examples:
 *   "Worker Placement"       → "worker-placement"
 *   "Push Your Luck"         → "push-your-luck"
 *   "Deck, Bag, and Pool Building" → "deck-bag-and-pool-building"
 *   "ペルソナ"                → "ペルソナ"
 */
export function toSlug(name: string): string {
  const lowered = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase();

  return hyphenate(lowered.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, '')) || hyphenate(lowered);
}

const hyphenate = (text: string): string => text.trim().replace(/[\s-]+/g, '-');
