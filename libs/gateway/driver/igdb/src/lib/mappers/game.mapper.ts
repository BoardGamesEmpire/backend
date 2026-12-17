import * as proto from '@boardgamesempire/proto-gateway';
import { DateTime } from 'luxon';
import {
  AgeRatingOrganization,
  GameStatus,
  GameType,
  IGDB_STEAM_EXTERNAL_GAME_SOURCE,
  OrganizationRating,
  PlatformType,
  Region,
} from '../constants';
import type {
  IgdbAgeRating,
  IgdbGame,
  IgdbGameType,
  IgdbLanguageEntry,
  IgdbNamedEntity,
  IgdbPlatform,
  IgdbReleaseDate,
  IgdbSearchNarrowing,
} from '../types';
import { resolveLanguageIds, toLanguageData } from './language.mapper';

/**
 * IGDB returns protocol-relative URLs (//images.igdb.com/...).
 * Prepend 'https:' to produce a valid absolute URL.
 */
function toAbsoluteUrl(url: string): string {
  return url.startsWith('//') ? `https:${url}` : url;
}

function resizeCoverUrl(url: string, size: string): string {
  return toAbsoluteUrl(url).replace(/t_[a-z0-9_]+/, size);
}

/** Read in UTC, as a release's year is, so the two never fall a day apart (#719). */
function toIsoDate(unixSeconds: number): string {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Luxon types toISODate as string | null, the null for an invalid DateTime, which only a timestamp outside Luxon's range makes (#1321)
  return <string>DateTime.fromSeconds(unixSeconds, { zone: 'utc' }).toISODate();
}

/**
 * Maps IGDB `category` to the proto ContentType.
 *
 * Types with no direct BGE equivalent take the nearest one: an episode or a
 * pack/add-on is DLC, a season is DLC of the game it names as `parent_game`
 * (#1396), and a fork is a base game. Only update=14 is left out, and falls
 * through to CONTENT_TYPE_UNSPECIFIED; the fetches never ask for updates (#1396).
 */
const IGDB_CONTENT_TYPE_MAP: Readonly<Partial<Record<IgdbGameType, proto.ContentType>>> = {
  [GameType.MainGame]: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  [GameType.DLC]: proto.ContentType.CONTENT_TYPE_DLC,
  [GameType.Expansion]: proto.ContentType.CONTENT_TYPE_EXPANSION,
  [GameType.Bundle]: proto.ContentType.CONTENT_TYPE_BUNDLE,
  [GameType.StandaloneExpansion]: proto.ContentType.CONTENT_TYPE_STANDALONE_EXPANSION,
  [GameType.Remake]: proto.ContentType.CONTENT_TYPE_REMAKE,
  [GameType.Remaster]: proto.ContentType.CONTENT_TYPE_REMASTER,

  [GameType.Episode]: proto.ContentType.CONTENT_TYPE_DLC,
  [GameType.Season]: proto.ContentType.CONTENT_TYPE_DLC,
  [GameType.ExpandedEdition]: proto.ContentType.CONTENT_TYPE_EXPANDED_EDITION,
  [GameType.Port]: proto.ContentType.CONTENT_TYPE_PORT,
  [GameType.Fork]: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  [GameType.PackAddon]: proto.ContentType.CONTENT_TYPE_DLC,
  [GameType.Mod]: proto.ContentType.CONTENT_TYPE_MOD,
};

function toContentType(category: IgdbGameType | undefined): proto.ContentType {
  return (category !== undefined && IGDB_CONTENT_TYPE_MAP[category]) || proto.ContentType.CONTENT_TYPE_UNSPECIFIED;
}

/**
 * Every content type the map names, which the DataGateway declares as its
 * coverage. A game of a type the map leaves out, such as one IGDB adds later,
 * can still come back, with its content type unspecified. Updates never come
 * back: every request leaves them out (#1396).
 */
export const IGDB_CONTENT_TYPES: readonly proto.ContentType[] = [
  ...new Set(Object.values(IGDB_CONTENT_TYPE_MAP).filter((type): type is proto.ContentType => type !== undefined)),
];

/**
 * IGDB platform_type → proto PlatformType.
 * Values 4 (operating_system) and 6 (computer) both map to PC.
 *
 * @see https://api-docs.igdb.com/#platform
 */
const IGDB_PLATFORM_TYPE_MAP: Readonly<Record<number, proto.PlatformType>> = {
  [PlatformType.Console]: proto.PlatformType.PLATFORM_TYPE_CONSOLE,
  [PlatformType.Arcade]: proto.PlatformType.PLATFORM_TYPE_ARCADE,
  [PlatformType.Platform]: proto.PlatformType.PLATFORM_TYPE_OTHER,
  [PlatformType.OperatingSystem]: proto.PlatformType.PLATFORM_TYPE_PC,
  [PlatformType.PortableConsole]: proto.PlatformType.PLATFORM_TYPE_PORTABLE,
  [PlatformType.Computer]: proto.PlatformType.PLATFORM_TYPE_PC,
};

export function toPlatformData(platform: IgdbPlatform): proto.PlatformData {
  const pcTypes: number[] = [PlatformType.OperatingSystem, PlatformType.Computer];
  const mobile = ['iOS', 'Android'];
  const platformType =
    pcTypes.includes(platform.platform_type ?? 0) && mobile.includes(platform.name)
      ? proto.PlatformType.PLATFORM_TYPE_MOBILE
      : IGDB_PLATFORM_TYPE_MAP[platform.platform_type ?? 0] || proto.PlatformType.PLATFORM_TYPE_OTHER;

  return {
    externalId: String(platform.id),
    name: platform.name,
    abbreviation: platform.abbreviation,
    platformType,
  };
}

/**
 * Every platform type toPlatformData produces, which the DataGateway declares
 * as its coverage: the map's, mobile for iOS and Android, and other for a
 * platform type the map doesn't name.
 */
export const IGDB_PLATFORM_TYPES: readonly proto.PlatformType[] = [
  ...new Set([
    ...Object.values(IGDB_PLATFORM_TYPE_MAP),
    proto.PlatformType.PLATFORM_TYPE_MOBILE,
    proto.PlatformType.PLATFORM_TYPE_OTHER,
  ]),
];

/** The IGDB keys of a map whose value is one of `values`, in IGDB's order. */
const igdbKeysOf = <T>(map: Readonly<Partial<Record<number, T>>>, values: readonly T[]): number[] =>
  Object.entries(map)
    .filter(([, value]) => value !== undefined && values.includes(value))
    .map(([key]) => Number(key))
    .sort((left, right) => left - right);

/**
 * The IGDB platform types a game on a platform of one of `platformTypes` may
 * have, or undefined when IGDB can't be asked for them. Narrowing may be
 * loose, since the server removes what the filter excludes, but it must not
 * leave a matching game out:
 * - Mobile asks for operating systems and computers, which is how IGDB types
 *   iOS and Android, so it returns PC games too, and PC returns iOS and
 *   Android ones.
 * - Other stands for any platform type the map doesn't name, or none at all,
 *   so a filter naming it isn't narrowed.
 */
function toIgdbPlatformTypes(platformTypes: readonly proto.PlatformType[]): PlatformType[] | undefined {
  if (platformTypes.includes(proto.PlatformType.PLATFORM_TYPE_OTHER)) {
    return undefined;
  }

  const mobile = platformTypes.includes(proto.PlatformType.PLATFORM_TYPE_MOBILE)
    ? [PlatformType.OperatingSystem, PlatformType.Computer]
    : [];

  return [...new Set([...igdbKeysOf(IGDB_PLATFORM_TYPE_MAP, platformTypes), ...mobile])].sort(
    (left, right) => left - right,
  );
}

/**
 * The first moment of `year` in UTC, in Unix seconds, or NaN for a year past
 * what a Date holds. Built with setUTCFullYear, since Date.UTC reads a year
 * from 0 to 99 as 1900 plus it (#719).
 */
export function utcYearStart(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);

  return date.getTime() / 1000;
}

/** IGDB holds a date as a signed 32-bit count of seconds: from late 1901 to early 2038. */
const IGDB_EARLIEST_SECOND = -(2 ** 31);
const IGDB_LATEST_SECOND = 2 ** 31 - 1;

/**
 * The first moment of `year` in Unix seconds, or an infinity on its side for
 * a year past what a Date holds, so it still compares as the year would.
 */
const yearStartSeconds = (year: number): number => {
  const seconds = utcYearStart(year);
  return Number.isFinite(seconds) ? seconds : year > 1970 ? Infinity : -Infinity;
};

/**
 * A publish-year range as IGDB narrowing: first release dates from 1 January
 * of the minimum, up to but not including 1 January of the year after the
 * maximum, in UTC so it agrees with the year each result is sent with (#719).
 * Undefined narrows nothing; null means no game IGDB has can match.
 *
 * IGDB refuses a filter on a value outside the span it holds dates in with a
 * 400 (#1082). A bound on the span's far side, a minimum before it or a
 * maximum after it, holds for every date IGDB has, so it is left out. It
 * still left out games with no date, though: when it was the range's only
 * bound and the range leaves those out, only dated games are asked for, so
 * undated ones the server would drop don't take a page's places. A bound
 * on its near side, a minimum after it or a maximum before it, holds for
 * none: only a game with no date can match, when the range includes those.
 */
function toYearNarrowing(
  range: proto.IntRange | undefined,
): Pick<IgdbSearchNarrowing, 'releasedBetween' | 'undatedOnly' | 'datedOnly'> | null | undefined {
  const from = typeof range?.min === 'number' ? yearStartSeconds(range.min) : undefined;
  const before = typeof range?.max === 'number' ? yearStartSeconds(range.max + 1) : undefined;
  const orUnknown = range?.includeUnknown === true;

  // As the server reads a range: one with no bound narrows nothing, whatever
  // it says of unknown years.
  if (from === undefined && before === undefined) {
    return undefined;
  }

  if ((from !== undefined && from > IGDB_LATEST_SECOND) || (before !== undefined && before <= IGDB_EARLIEST_SECOND)) {
    return orUnknown ? { undatedOnly: true } : null;
  }

  const lower = from !== undefined && from >= IGDB_EARLIEST_SECOND ? from : undefined;
  const upper = before !== undefined && before <= IGDB_LATEST_SECOND ? before : undefined;

  if (lower === undefined && upper === undefined) {
    return orUnknown ? undefined : { datedOnly: true };
  }

  return {
    releasedBetween: {
      ...(lower === undefined ? {} : { from: lower }),
      ...(upper === undefined ? {} : { before: upper }),
      orUnknown,
    },
  };
}

/**
 * A search's filter in IGDB's terms, or null when nothing IGDB has can match
 * it, so IGDB needn't be asked. A content type asks for every game type that
 * maps to it, so a base game asks for main games and forks. A publish year
 * asks for first release dates within it.
 */
export function toSearchNarrowing(filter: proto.SearchFilter | undefined): IgdbSearchNarrowing | null {
  const contentTypes = filter?.contentTypes ?? [];
  const platformTypes = filter?.platformTypes ?? [];

  const gameTypes = contentTypes.length > 0 ? igdbKeysOf(IGDB_CONTENT_TYPE_MAP, contentTypes) : undefined;
  const igdbPlatformTypes = platformTypes.length > 0 ? toIgdbPlatformTypes(platformTypes) : undefined;
  const years = toYearNarrowing(filter?.publishYear);

  if (gameTypes?.length === 0 || igdbPlatformTypes?.length === 0 || years === null) {
    return null;
  }

  return {
    ...(gameTypes && { gameTypes }),
    ...(igdbPlatformTypes && { platformTypes: igdbPlatformTypes }),
    ...years,
  };
}

/**
 * IGDB game-level `status` → proto ReleaseStatus.
 * Applied uniformly to all release entries for that game.
 */
const IGDB_RELEASE_STATUS_MAP: Readonly<Record<number, proto.ReleaseStatus>> = {
  [GameStatus.Released]: proto.ReleaseStatus.RELEASE_STATUS_RELEASED,
  [GameStatus.Alpha]: proto.ReleaseStatus.RELEASE_STATUS_ALPHA,
  [GameStatus.Beta]: proto.ReleaseStatus.RELEASE_STATUS_BETA,
  [GameStatus.EarlyAccess]: proto.ReleaseStatus.RELEASE_STATUS_EARLY_ACCESS,
  [GameStatus.Offline]: proto.ReleaseStatus.RELEASE_STATUS_OFFLINE,
  [GameStatus.Cancelled]: proto.ReleaseStatus.RELEASE_STATUS_CANCELLED,
  [GameStatus.Rumored]: proto.ReleaseStatus.RELEASE_STATUS_RUMOURED,
  [GameStatus.Delisted]: proto.ReleaseStatus.RELEASE_STATUS_DELISTED,
};

function toReleaseStatus(igdbStatus: number | undefined): proto.ReleaseStatus {
  return (
    (igdbStatus !== undefined && IGDB_RELEASE_STATUS_MAP[igdbStatus]) || proto.ReleaseStatus.RELEASE_STATUS_UNSPECIFIED
  );
}

/**
 * IGDB region enum (1-10) → proto RegionData.
 * externalId is the string representation of the IGDB region enum value.
 */
const IGDB_REGION_MAP: Readonly<Record<number, Omit<proto.RegionData, 'externalId'>>> = {
  [Region.Europe]: { name: 'Europe', regionCode: 'eu' },
  [Region.NorthAmerica]: { name: 'North America', regionCode: 'us' },
  [Region.Australia]: { name: 'Australia', regionCode: 'au' },
  [Region.NewZealand]: { name: 'New Zealand', regionCode: 'nz' },
  [Region.Japan]: { name: 'Japan', regionCode: 'jp' },
  [Region.China]: { name: 'China', regionCode: 'cn' },
  [Region.Asia]: { name: 'Asia', regionCode: 'as' },
  [Region.Worldwide]: { name: 'Worldwide', regionCode: 'ww' },
  [Region.Korea]: { name: 'Korea', regionCode: 'kr' },
  [Region.Brazil]: { name: 'Brazil', regionCode: 'br' },
};

function toRegionData(igdbRegion: number): proto.RegionData {
  const known = IGDB_REGION_MAP[igdbRegion];
  return known
    ? { externalId: String(igdbRegion), ...known }
    : { externalId: String(igdbRegion), name: `Region ${igdbRegion}`, regionCode: String(igdbRegion) };
}

/**
 * Groups IGDB's flat release_dates list by platform, producing one
 * GameReleaseData per platform. Each regional entry within that platform
 * becomes a LocalizationData.
 *
 * IGDB does not provide localized titles — localizedTitle is always undefined.
 * The game-level status is applied uniformly to all releases.
 */
function toGameReleaseDataList(
  releaseDates: IgdbReleaseDate[],
  gameStatus: number | undefined,
  languages: proto.LanguageData[],
): proto.GameReleaseData[] {
  const byPlatform = new Map<number, { entries: IgdbReleaseDate[]; platform: IgdbPlatform }>();

  for (const rd of releaseDates) {
    const existing = byPlatform.get(rd.platform.id);
    if (existing) {
      existing.entries.push(rd);
    } else {
      byPlatform.set(rd.platform.id, { platform: rd.platform, entries: [rd] });
    }
  }

  const status = toReleaseStatus(gameStatus);

  return Array.from(byPlatform.values()).map(({ platform, entries }) => {
    const worldwide = entries.find((e) => e.region === Region.Worldwide);
    const primaryEntry = worldwide ?? entries.reduce((a, b) => ((a.date ?? Infinity) < (b.date ?? Infinity) ? a : b));
    // proto release_date is contractually ISO 8601 (see GameReleaseData). IGDB's
    // `human` field is a free-form string ("2020 Q3", "TBD") that would produce
    // an Invalid Date downstream and fail the whole import, so drop it when
    // there's no precise unix timestamp — the field is optional.
    const releaseDate = primaryEntry.date ? toIsoDate(primaryEntry.date) : undefined;

    const localizations: proto.LocalizationData[] = entries
      .filter((e) => e.region !== undefined)
      .map((e) => ({
        region: toRegionData(e.region!),
        releaseDate: e.date ? toIsoDate(e.date) : undefined,
      }));

    return {
      externalId: String(primaryEntry.id),
      platform: toPlatformData(platform),
      status: releaseStatusFromDate(status, releaseDate),
      releaseDate,
      // IGDB structures edition variants differently from BGG: deluxe / GOTY /
      // anniversary editions are separate Game records linked via version_parent
      // and surface in our model as separate Games with content_type=ExpandedEdition,
      // connected via GameExpansion. release_dates carry only availability metadata
      // (platform, region, date) — which is the right shape for IGDB's data because
      // edition-level metadata (description, image, bundled content) lives at the
      // parent Game record, not at the release.
      //
      // Steam, PSN, and Xbox follow the same pattern (separate product IDs per
      // edition). BGG is the outlier — its version block carries printing-level
      // edition data inline because BGG's "version" concept is closer to a
      // physical SKU/printing than a digital product variant.
      //
      // The only release-level field IGDB gives us is the year, derived from the
      // canonical date.
      releaseYear: primaryEntry.date ? toYearPublished(primaryEntry.date) : undefined,
      localizations,
      languages,
    } satisfies proto.GameReleaseData;
  });
}

function releaseStatusFromDate(
  currentStatus: proto.ReleaseStatus,
  releaseDate: string | undefined,
): proto.ReleaseStatus {
  if (!releaseDate || currentStatus !== proto.ReleaseStatus.RELEASE_STATUS_UNSPECIFIED) {
    return currentStatus;
  }

  const now = DateTime.now();
  const release = DateTime.fromISO(releaseDate);
  return release < now ? proto.ReleaseStatus.RELEASE_STATUS_RELEASED : currentStatus;
}

/**
 * IGDB age_rating `category` field (the authority) → proto AgeRatingAuthority.
 */
const IGDB_AGE_RATING_AUTHORITY_MAP: Readonly<Partial<Record<AgeRatingOrganization, proto.AgeRatingAuthority>>> = {
  [AgeRatingOrganization.ESRB]: proto.AgeRatingAuthority.AGE_RATING_AUTHORITY_ESRB,
  [AgeRatingOrganization.PEGI]: proto.AgeRatingAuthority.AGE_RATING_AUTHORITY_PEGI,
  [AgeRatingOrganization.CERO]: proto.AgeRatingAuthority.AGE_RATING_AUTHORITY_CERO,
  [AgeRatingOrganization.USK]: proto.AgeRatingAuthority.AGE_RATING_AUTHORITY_USK,
  [AgeRatingOrganization.ACB]: proto.AgeRatingAuthority.AGE_RATING_AUTHORITY_ACB,
};

/**
 * Globally-unique IGDB rating enum value → human-readable label.
 * Values sourced from the IGDB age_ratings enum documentation.
 */
const IGDB_RATING_LABEL_MAP: Readonly<Record<number, string>> = {
  // PEGI
  [OrganizationRating.PEGI_3]: 'PEGI 3',
  [OrganizationRating.PEGI_7]: 'PEGI 7',
  [OrganizationRating.PEGI_12]: 'PEGI 12',
  [OrganizationRating.PEGI_16]: 'PEGI 16',
  [OrganizationRating.PEGI_18]: 'PEGI 18',

  // ESRB
  [OrganizationRating.ESRB_RP]: 'RP',
  [OrganizationRating.ESRB_EC]: 'EC',
  [OrganizationRating.ESRB_E]: 'E',
  [OrganizationRating.ESRB_E10]: 'E10+',
  [OrganizationRating.ESRB_T]: 'T',
  [OrganizationRating.ESRB_M]: 'M',
  [OrganizationRating.ESRB_AO]: 'AO',

  // CERO
  [OrganizationRating.CERO_A]: 'A',
  [OrganizationRating.CERO_B]: 'B',
  [OrganizationRating.CERO_C]: 'C',
  [OrganizationRating.CERO_D]: 'D',
  [OrganizationRating.CERO_Z]: 'Z',

  // USK
  [OrganizationRating.USK_0]: 'USK 0',
  [OrganizationRating.USK_6]: 'USK 6',
  [OrganizationRating.USK_12]: 'USK 12',
  [OrganizationRating.USK_16]: 'USK 16',
  [OrganizationRating.USK_18]: 'USK 18',

  [OrganizationRating.GRAC_ALL]: 'GRAC ALL',
  [OrganizationRating.GRAC_12]: 'GRAC 12',
  [OrganizationRating.GRAC_15]: 'GRAC 15',
  [OrganizationRating.GRAC_18]: 'GRAC 18',
  [OrganizationRating.GRAC_19]: 'GRAC 19',

  // CLASS IND (Brazil)
  [OrganizationRating.CLASS_IND_L]: 'L',
  [OrganizationRating.CLASS_IND_10]: '10',
  [OrganizationRating.CLASS_IND_12]: '12',
  [OrganizationRating.CLASS_IND_14]: '14',
  [OrganizationRating.CLASS_IND_16]: '16',
  [OrganizationRating.CLASS_IND_18]: '18',

  // ACB (Australia)
  [OrganizationRating.ACB_G]: 'G',
  [OrganizationRating.ACB_PG]: 'PG',
  [OrganizationRating.ACB_M]: 'M',
  [OrganizationRating.ACB_MA15]: 'MA15+',
  [OrganizationRating.ACB_R18]: 'R18+',
  [OrganizationRating.ACB_RC]: 'RC',
};

function toAgeRatingData(rating: IgdbAgeRating): proto.AgeRatingData | null {
  const authority = IGDB_AGE_RATING_AUTHORITY_MAP[rating.organization];
  if (!authority) {
    return null;
  }

  return {
    authority,
    rating: IGDB_RATING_LABEL_MAP[rating.rating_category] ?? String(rating.rating_category),
    synopsis: rating.synopsis,
  } satisfies proto.AgeRatingData;
}

function toThemeData(entity: IgdbNamedEntity): proto.ThemeData {
  return {
    externalId: String(entity.id),
    name: entity.name,
  } satisfies proto.ThemeData;
}

export function toCategoryData(entity: IgdbNamedEntity): proto.CategoryData {
  return {
    externalId: String(entity.id),
    name: entity.name,
  } satisfies proto.CategoryData;
}

/** The base game IGDB names for a game: its `parent_game`, or else its `version_parent` (#971). */
function toBaseGameExternalIds(game: IgdbGame): string[] {
  const ref = game.parent_game ?? game.version_parent;
  return typeof ref === 'number' ? [String(ref)] : [];
}

/** The bundles IGDB lists the game in, each once, in IGDB's order (#1394). */
function toBundleExternalIds(game: IgdbGame): string[] {
  return [...new Set((game.bundles ?? []).map(String))];
}

/**
 * The game's Steam apps as cross-references, each once, in IGDB's order. An
 * entry at another service is left out until that service is an upstream, and
 * one with no uid can never match, so it's left out too. A uid is trimmed and
 * otherwise kept exactly as IGDB gives it (#926).
 */
function toCrossReferences(game: IgdbGame): proto.CrossReference[] {
  const steamApps = (game.external_games ?? [])
    .filter((entry) => entry.external_game_source === IGDB_STEAM_EXTERNAL_GAME_SOURCE)
    .map((entry) => entry.uid?.trim() ?? '')
    .filter((uid) => uid !== '');

  return [...new Set(steamApps)].map((id) => ({ upstream: proto.Upstream.UPSTREAM_STEAM, id }));
}

/** The year of a Unix-seconds date, in UTC, as IGDB's search narrowing reads it (#719). */
function toYearPublished(unixSeconds: number | undefined): number | undefined {
  return unixSeconds !== undefined ? new Date(unixSeconds * 1000).getUTCFullYear() : undefined;
}

/**
 * Maps an IgdbGame to the lean GameSearchData used in streaming search results.
 * `availablePlatforms` allows the client to render platform chips on the
 * search card without a subsequent FetchGame round-trip.
 */
export function toGameSearchData(game: IgdbGame): proto.GameSearchData {
  const languages = toLanguageDataList((game.language_supports ?? []).map((ls) => ls.language));
  const availableReleases = toGameReleaseDataList(
    // Search data doesn't have release_dates — produce one release per
    // platform using platform-level data only, no localization detail.
    (game.platforms ?? []).map((p) => ({
      id: p.id,
      platform: p,
      region: undefined,
      date: game.first_release_date,
    })),
    game.game_status,
    languages,
  );

  return {
    externalId: String(game.id),
    title: game.name,
    contentType: toContentType(game.game_type),
    yearPublished: toYearPublished(game.first_release_date),
    thumbnailUrl: game.cover ? resizeCoverUrl(game.cover.url, 't_cover_big') : undefined,
    sourceUrl: game.url,
    averageRating: game.total_rating,
    summary: game.summary,
    availablePlatforms: (game.platforms ?? []).map(toPlatformData),
    availableReleases,
    baseGameExternalIds: toBaseGameExternalIds(game),
    crossReferences: toCrossReferences(game),
  };
}

/**
 * The prefix of a family's external id, by the IGDB resource it comes from.
 * IGDB numbers franchises and collections separately, so franchise 7 and
 * collection 7 are two families: the prefix keeps their external ids apart
 * (#1395).
 */
export const IGDB_FAMILY_PREFIX = { collection: 'collection:', franchise: 'franchise:' } as const;

/**
 * An IGDB franchise (a universe) or collection (a series) as a family. IGDB's
 * own resource names stay here: the server sees a kind (#1395).
 */
function toFamilyData(entity: IgdbNamedEntity, prefix: string, kind: proto.FamilyKind): proto.FamilyData {
  return { externalId: `${prefix}${entity.id}`, kind, name: entity.name };
}

/**
 * A game's franchises: its main one, which IGDB keeps in `franchise`, then the
 * others in `franchises`, each once (#1395).
 */
function franchisesOf(game: IgdbGame): IgdbNamedEntity[] {
  const all = [...(game.franchise ? [game.franchise] : []), ...(game.franchises ?? [])];
  return [...new Map(all.map((franchise) => [franchise.id, franchise])).values()];
}

/**
 * Maps an IgdbGame to the full GameData used by the import worker.
 *
 * IGDB-specific notes:
 * - `artists` is always empty (IGDB has no separate artist role).
 * - `mechanics` is always empty (IGDB has no equivalent concept).
 * - `bayesRating`, `minPlayers`, `maxPlayers`, `minPlaytime`, `maxPlaytime`,
 *   `minAge`, `complexityWeight` are board-game fields with no IGDB equivalent.
 */
export function toGameData(game: IgdbGame, locale?: string): proto.GameData {
  const designers: proto.PersonData[] = (game.involved_companies ?? [])
    .filter((ic) => ic.developer)
    .map((ic) => ({ externalId: String(ic.company.id), name: ic.company.name }));

  const publishers: proto.PublisherData[] = (game.involved_companies ?? [])
    .filter((ic) => ic.publisher)
    .map((ic) => ({
      externalId: String(ic.company.id),
      name: ic.company.name,
      website: ic.company.websites?.[0]?.url,
    }));

  const families: proto.FamilyData[] = [
    ...franchisesOf(game).map((franchise) =>
      toFamilyData(franchise, IGDB_FAMILY_PREFIX.franchise, proto.FamilyKind.FAMILY_KIND_UNIVERSE),
    ),
    ...(game.collections ?? []).map((collection) =>
      toFamilyData(collection, IGDB_FAMILY_PREFIX.collection, proto.FamilyKind.FAMILY_KIND_SERIES),
    ),
  ];

  const allowedLanguageIds = resolveLanguageIds(locale);
  const categories: proto.CategoryData[] = (game.genres ?? []).map(toCategoryData);
  const languages = toLanguageDataList(
    (game.language_supports ?? []).map((ls) => ls.language).filter((lang) => filterLocale(lang, allowedLanguageIds)),
  );

  const platforms = (game.platforms ?? []).map(toPlatformData);
  const releases = toGameReleaseDataList(game.release_dates ?? [], game.game_status, languages);

  const themes = (game.themes ?? []).map(toThemeData);
  const ageRatings: proto.AgeRatingData[] = (game.age_ratings ?? [])
    .map(toAgeRatingData)
    .filter((r): r is proto.AgeRatingData => r !== null);

  return {
    ageRatings,
    artists: [],
    averageRating: game.total_rating,
    baseGameExternalIds: toBaseGameExternalIds(game),
    crossReferences: toCrossReferences(game),
    worksWithExternalIds: [],
    contentExternalIds: [],
    bundleExternalIds: toBundleExternalIds(game),

    categories,
    contentType: toContentType(game.game_type),
    description: game.summary,
    designers,
    dlc: [],

    externalId: String(game.id),
    families,
    imageUrl: game.cover ? resizeCoverUrl(game.cover.url, 't_cover_big_2x') : undefined,

    mechanics: [],
    metadataKeys: [],
    metadataValues: [],

    platforms,
    publishers,
    ratingsCount: game.total_rating_count,
    releases,

    sourceUrl: game.url,
    summary: game.summary,

    themes,
    thumbnailUrl: game.cover ? resizeCoverUrl(game.cover.url, 't_cover_big') : undefined,
    title: game.name,

    yearPublished: toYearPublished(game.first_release_date),
  };
}

function filterLocale(lang: IgdbLanguageEntry, languageIds: number[]): boolean {
  if (languageIds.length === 0) {
    return true;
  }

  return languageIds.includes(lang.id);
}

/**
 * Deduplicates LanguageData by canonical tag. Distinct locales stay distinct
 * (en-US and en-GB, zh-Hans and zh-Hant) — only true duplicates collapse.
 */
function toLanguageDataList(languageEntries: IgdbLanguageEntry[]): proto.LanguageData[] {
  const seen = new Set<string>();
  const result: proto.LanguageData[] = [];

  for (const entry of languageEntries) {
    const mapped = toLanguageData(entry);
    const key = mapped?.ietfTag;
    if (mapped && key && !seen.has(key)) {
      seen.add(key);
      result.push(mapped);
    }
  }

  return result;
}
