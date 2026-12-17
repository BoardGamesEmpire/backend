/**
 * Normalizes a display name to a lowercase, hyphenated slug suitable for
 * use as a unique key on Mechanic, Category, Family, and Platform records.
 *
 * Steps:
 *  1. NFD decompose → strip the combining diacritics of Latin letters only
 *     (café → cafe), then compose again, so a kana or Hangul syllable stays
 *     one character. In another script a mark can make the letter (Cyrillic
 *     й is и plus a breve), so it stays.
 *  2. Lowercase
 *  3. Remove anything that isn't a letter, mark or number, of any script, or
 *     whitespace/hyphen, along with the marks on what is removed, such as an
 *     emoji's variation selector
 *  4. Collapse runs of whitespace to a single hyphen
 *
 * A name of no letter or number, such as one of symbols only, keeps its
 * symbols instead, with only its spacing and hyphens collapsed, so it doesn't
 * slug to '' and take every other such name's record (#1395). Only a blank
 * name slugs to ''.
 *
 * Examples:
 *   "Worker Placement"       → "worker-placement"
 *   "Push Your Luck"         → "push-your-luck"
 *   "Deck, Bag, and Pool Building" → "deck-bag-and-pool-building"
 *   "ペルソナ"                → "ペルソナ"
 *   "Май"                    → "май"
 */
export function toSlug(name: string): string {
  const lowered = name
    .normalize('NFD')
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1')
    .normalize('NFC')
    .toLowerCase();

  return LETTER_OR_NUMBER.test(lowered) ? hyphenate(lowered.replace(STRIPPED_WITH_MARKS, '')) : hyphenate(lowered);
}

const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;

const STRIPPED_WITH_MARKS = /[^\p{L}\p{M}\p{N}\s-]\p{M}*/gu;

const hyphenate = (text: string): string => text.trim().replace(/[\s-]+/g, '-');
