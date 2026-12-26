import type { Prisma } from '@bge/database';
import { DatabaseService, LanguageCodeFormat, LanguageLinkOrigin, LanguageLinkStatus } from '@bge/database';
import { canonicalizeTag, LANGUAGE_TAG_MAX_LENGTH, maximizeTag, parseTag, shorterTags } from '@bge/locale';
import { describeThrown } from '@bge/logger';
import { Injectable, Logger } from '@nestjs/common';
import { iso6393 as iso6393Registry } from 'iso-639-3';

/** How a DataGateway reads the search language, as its row stores it. */
export interface SearchLanguageFormats {
  /** Most preferred first. Empty when it declared none. */
  readonly acceptedLanguageCodeFormats: readonly LanguageCodeFormat[];

  readonly passthroughSearchLanguage: boolean | null;
}

const LINK_FIELDS = {
  format: true,
  origin: true,
  tag: { select: { tag: true } },
  value: true,
} satisfies Prisma.LanguageGatewayLinkSelect;

type LanguageLinkRow = Prisma.LanguageGatewayLinkGetPayload<{ select: typeof LINK_FIELDS }>;

/**
 * Turns the search language, a language tag, into the code one DataGateway
 * accepts (#39): the value its own language link gives the tag or the nearest
 * tag to it, else a code computed from the tag. A name is never computed,
 * since only the DataGateway knows how it spells one.
 */
@Injectable()
export class SearchLanguageService {
  private readonly logger = new Logger(SearchLanguageService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * The code to send the DataGateway, or undefined to send none. Never
   * rejects: the search language is a preference, so a failed read is logged
   * and counts as finding nothing.
   */
  async translate(
    gatewayId: string,
    searchLanguage: string | undefined,
    formats: SearchLanguageFormats,
  ): Promise<string | undefined> {
    // The length first: canonicalizeTag's time grows with its square, and a
    // gRPC request or a job payload hasn't passed the API's limit (#1969).
    const trimmed = searchLanguage?.trim();
    if (!trimmed || trimmed.length > LANGUAGE_TAG_MAX_LENGTH) {
      return undefined;
    }

    const tag = canonicalizeTag(trimmed);
    if (!tag) {
      return undefined;
    }

    if (formats.passthroughSearchLanguage) {
      return tag;
    }

    const accepted = formats.acceptedLanguageCodeFormats;
    if (accepted.length === 0) {
      return undefined;
    }

    return (await this.linkedValue(gatewayId, tag, accepted)) ?? computedCode(tag, accepted);
  }

  /**
   * The value of the DataGateway's Resolved link nearest to the tag, by its
   * most preferred format first: an earlier format's shorter form comes
   * before a later format's exact match.
   */
  private async linkedValue(
    gatewayId: string,
    tag: string,
    accepted: readonly LanguageCodeFormat[],
  ): Promise<string | undefined> {
    const links = await this.readLinks(gatewayId, primarySubtag(tag), accepted);
    const candidates = candidatesFor(
      tag,
      links.flatMap((link) => (link.tag ? [link.tag.tag] : [])),
    );

    for (const format of accepted) {
      for (const candidate of candidates) {
        const [first] = links
          .filter((link) => link.format === format && link.tag?.tag === candidate)
          .sort(byOriginThenValue);

        if (first) {
          return first.value;
        }
      }
    }

    return undefined;
  }

  /**
   * Every link of one language: the tags that start with its subtag, and
   * those its Language holds under another, as Norwegian holds no and nb.
   */
  private async readLinks(
    gatewayId: string,
    language: string,
    accepted: readonly LanguageCodeFormat[],
  ): Promise<LanguageLinkRow[]> {
    try {
      return await this.db.languageGatewayLink.findMany({
        where: {
          gatewayId,
          status: LanguageLinkStatus.Resolved,
          format: { in: [...accepted] },
          tag: {
            OR: [
              { tag: language },
              { tag: { startsWith: `${language}-` } },
              { language: { tags: { some: { tag: language } } } },
            ],
          },
        },
        select: LINK_FIELDS,
      });
    } catch (error) {
      this.logger.warn(
        `Could not read the language links of DataGateway ${gatewayId}; computing its search language instead: ${describeThrown(error)}`,
      );

      return [];
    }
  }
}

/**
 * The tags to take a link from, nearest first, given the tags the
 * DataGateway links for this language (#39):
 *
 *  1. the tag and its shorter forms, then its likely script when it names a
 *     region alone: zh-TW, then zh-Hant;
 *  2. the bare language;
 *  3. the Language's tags under another subtag: no for nb.
 *
 * Linked tags in the same script as the tag come before the bare language
 * when that reads as another script, so zh-Hant asks for zh-TW, not for zh,
 * which most DataGateways read as Simplified Chinese. Otherwise they come
 * after it, and only for a tag that names its script: pt-PT is no answer to
 * pt-BR.
 */
function candidatesFor(tag: string, linked: readonly string[]): string[] {
  const language = primarySubtag(tag);
  const longer = [tag, ...shorterTags(tag)].filter((form) => form !== language);
  const otherSubtags = linked.filter((other) => primarySubtag(other) !== language).sort();

  const parsed = parseTag(tag);
  const likely = maximizeTag(tag);
  const script = likely?.script;
  if (!script) {
    return [...longer, language, ...otherSubtags];
  }

  if (parsed?.region && !parsed.script) {
    longer.push(`${language}-${script}`);
  }

  const inScript = linked
    .filter((other) => primarySubtag(other) === language && maximizeTag(other)?.script === script)
    .sort();
  // The tag's likely region first, so zh-Hant prefers zh-TW to zh-HK.
  const nearest = [...inScript.filter((other) => maximizeTag(other)?.region === likely.region), ...inScript];

  if (maximizeTag(language)?.script !== script) {
    return [...longer, ...nearest, language, ...otherSubtags];
  }

  return [...longer, language, ...(parsed?.script ? nearest : []), ...otherSubtags];
}

/** The language a canonical tag starts with: zh, for zh-Hant-TW. */
function primarySubtag(tag: string): string {
  return tag.split('-')[0];
}

/** The first code an accepted format can be computed from the tag itself. */
function computedCode(tag: string, accepted: readonly LanguageCodeFormat[]): string | undefined {
  for (const format of accepted) {
    const code = codeIn(format, tag);
    if (code) {
      return code;
    }
  }

  return undefined;
}

function codeIn(format: LanguageCodeFormat, tag: string): string | undefined {
  const language = primarySubtag(tag);
  // From the registry, not the server's own languages, which are only the
  // core ones and those a DataGateway added (#39).
  const registered = iso6393Registry.find((candidate) => candidate.iso6391 === language);

  switch (format) {
    case LanguageCodeFormat.IetfBcp47:
      return tag;
    case LanguageCodeFormat.Iso6391:
      return registered?.iso6391;
    case LanguageCodeFormat.Iso6393:
      // A three-letter subtag is sent unchecked: the registry package lacks
      // codes ISO has added since 2022, such as tok.
      return language.length === 3 ? language : registered?.iso6393;
    default:
      return undefined;
  }
}

/** An interview's link before an import's, then the lowest value. */
function byOriginThenValue(a: LanguageLinkRow, b: LanguageLinkRow): number {
  if (a.origin !== b.origin) {
    return a.origin === LanguageLinkOrigin.Interview ? -1 : 1;
  }

  return a.value < b.value ? -1 : 1;
}
