import * as proto from '@boardgamesempire/proto-gateway';
import { BggLinkType } from '../constants';
import type { BggLink } from '../types';
import { decodeText } from './decode-text';

/**
 * Internal mapping from BGG language display names to canonical ISO
 * codes. BGG language values are English display names ("Afrikaans",
 * "German", "Korean"); this map resolves them to ISO 639-3 + 639-1.
 *
 * Coverage: the ~40 languages most commonly tagged on BGG releases.
 *
 * This map is gateway-internal: it seeds the host's LanguageGatewayLink
 * rows via the ListLanguages capabilities interview. A name the map lacks
 * still goes on, as a name with no ISO codes, and the server holds it as an
 * Unresolved link for review (#717).
 */
interface BggLanguage {
  readonly iso6391?: string;
  readonly iso6393: string;
  readonly name: string;
}

const BGG_LANGUAGE_MAP: Readonly<Record<string, BggLanguage>> = {
  Afrikaans: { iso6393: 'afr', iso6391: 'af', name: 'Afrikaans' },
  Arabic: { iso6393: 'ara', iso6391: 'ar', name: 'Arabic' },
  Bulgarian: { iso6393: 'bul', iso6391: 'bg', name: 'Bulgarian' },
  Catalan: { iso6393: 'cat', iso6391: 'ca', name: 'Catalan' },
  Chinese: { iso6393: 'zho', iso6391: 'zh', name: 'Chinese' },
  Croatian: { iso6393: 'hrv', iso6391: 'hr', name: 'Croatian' },
  Czech: { iso6393: 'ces', iso6391: 'cs', name: 'Czech' },
  Danish: { iso6393: 'dan', iso6391: 'da', name: 'Danish' },
  Dutch: { iso6393: 'nld', iso6391: 'nl', name: 'Dutch' },
  English: { iso6393: 'eng', iso6391: 'en', name: 'English' },
  Estonian: { iso6393: 'est', iso6391: 'et', name: 'Estonian' },
  Finnish: { iso6393: 'fin', iso6391: 'fi', name: 'Finnish' },
  French: { iso6393: 'fra', iso6391: 'fr', name: 'French' },
  German: { iso6393: 'deu', iso6391: 'de', name: 'German' },
  Greek: { iso6393: 'ell', iso6391: 'el', name: 'Greek' },
  Hebrew: { iso6393: 'heb', iso6391: 'he', name: 'Hebrew' },
  Hungarian: { iso6393: 'hun', iso6391: 'hu', name: 'Hungarian' },
  Indonesian: { iso6393: 'ind', iso6391: 'id', name: 'Indonesian' },
  Italian: { iso6393: 'ita', iso6391: 'it', name: 'Italian' },
  Japanese: { iso6393: 'jpn', iso6391: 'ja', name: 'Japanese' },
  Korean: { iso6393: 'kor', iso6391: 'ko', name: 'Korean' },
  Latvian: { iso6393: 'lav', iso6391: 'lv', name: 'Latvian' },
  Lithuanian: { iso6393: 'lit', iso6391: 'lt', name: 'Lithuanian' },
  Norwegian: { iso6393: 'nor', iso6391: 'no', name: 'Norwegian' },
  Polish: { iso6393: 'pol', iso6391: 'pl', name: 'Polish' },
  Portuguese: { iso6393: 'por', iso6391: 'pt', name: 'Portuguese' },
  Romanian: { iso6393: 'ron', iso6391: 'ro', name: 'Romanian' },
  Russian: { iso6393: 'rus', iso6391: 'ru', name: 'Russian' },
  Serbian: { iso6393: 'srp', iso6391: 'sr', name: 'Serbian' },
  Slovak: { iso6393: 'slk', iso6391: 'sk', name: 'Slovak' },
  Slovenian: { iso6393: 'slv', iso6391: 'sl', name: 'Slovenian' },
  Spanish: { iso6393: 'spa', iso6391: 'es', name: 'Spanish' },
  Swedish: { iso6393: 'swe', iso6391: 'sv', name: 'Swedish' },
  Thai: { iso6393: 'tha', iso6391: 'th', name: 'Thai' },
  Turkish: { iso6393: 'tur', iso6391: 'tr', name: 'Turkish' },
  Ukrainian: { iso6393: 'ukr', iso6391: 'uk', name: 'Ukrainian' },
  Vietnamese: { iso6393: 'vie', iso6391: 'vi', name: 'Vietnamese' },
};

/**
 * Resolve a single BGG language link to proto LanguageData. A name the map
 * lacks comes back as a name alone, for the server to hold for review (#717).
 * Returns null for a link that isn't a language, or has a blank value.
 */
export function toLanguageData(link: BggLink): proto.LanguageData | null {
  if (link.type !== BggLinkType.Language) {
    return null;
  }

  // Decoded before the lookup, so an encoded name still finds its entry (#716).
  const name = decodeText(link.value).trim();
  if (!name) {
    return null;
  }

  // An own-key check, so a name such as "constructor" isn't read off the prototype (#717).
  const known = Object.hasOwn(BGG_LANGUAGE_MAP, name) ? BGG_LANGUAGE_MAP[name] : undefined;
  if (!known) {
    return { name } satisfies proto.LanguageData;
  }

  return {
    iso6393: known.iso6393,
    iso6391: known.iso6391,
    name: known.name,
  } satisfies proto.LanguageData;
}

/**
 * Filter a link array down to its language entries, known or not, each name
 * once. The display name is BGG's identity for a language, and multilingual
 * editions sometimes carry the same language link twice.
 */
export function toLanguageDataList(links: readonly BggLink[]): proto.LanguageData[] {
  const seen = new Set<string>();
  const result: proto.LanguageData[] = [];

  for (const link of links) {
    const mapped = toLanguageData(link);
    if (mapped && !seen.has(mapped.name)) {
      seen.add(mapped.name);
      result.push(mapped);
    }
  }

  return result;
}

/**
 * The full internal map as ListLanguages interview entries. BGG's native
 * vocabulary is English display names, so `value` is the display name and
 * `format` is NAME; the hand-curated ISO codes ride along as enrichments.
 */
export function toGatewayLanguageEntries(): proto.GatewayLanguageEntry[] {
  return Object.entries(BGG_LANGUAGE_MAP).map(([bggName, lang]) => ({
    value: bggName,
    format: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME,
    iso6393: lang.iso6393,
    iso6391: lang.iso6391,
    name: lang.name,
  }));
}
