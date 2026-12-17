import type { AgeRatingOrganization, PlatformType } from '../constants';

/**
 * Shapes returned by the IGDB API
 *
 * Only fields requested by BGE are typed here. IGDB enum values are documented
 * inline; the full reference is at https://api-docs.igdb.com
 */

/**
 * What a search asks IGDB for beyond its query, in IGDB's own types. A list
 * left unset doesn't narrow, and a list set is never empty.
 */
export interface IgdbSearchNarrowing {
  /**
   * Only games with a first release date: every bound the range a search
   * asks for holds for every date IGDB has, but the range leaves unknown
   * ones out (#1082).
   */
  datedOnly?: true;

  /** The game types to ask for. */
  gameTypes?: readonly IgdbGameType[];

  /** The platform types a game must have a platform of. */
  platformTypes?: readonly IgdbPlatformType[];

  /**
   * The first release dates to ask for, in Unix seconds: from `from`, and
   * before `before`. A game with no first release date is asked for too when
   * `orUnknown` (#719).
   */
  releasedBetween?: { readonly before?: number; readonly from?: number; readonly orUnknown: boolean };

  /**
   * Only games with no first release date: the range a search asks for
   * holds no date IGDB has, though it includes unknown ones (#1082).
   */
  undatedOnly?: true;
}

export interface IgdbCover {
  id: number;

  /**
   * Protocol-relative URL: //images.igdb.com/igdb/image/upload/<size>/<hash>.jpg
   */
  url: string;
}

export interface IgdbWebsite {
  url: string;
}

export interface IgdbNamedEntity {
  id: number;
  name: string;
}

/**
 * Partial parent reference embedded in expansions / DLCs.
 */
export interface IgdbGameRef {
  id: number;
}

export interface IgdbCompany {
  id: number;
  name: string;
  websites?: IgdbWebsite[];
}

export interface IgdbInvolvedCompany {
  company: IgdbCompany;
  developer: boolean;
  id: number;
  publisher: boolean;
}

/**
 * IGDB platform_type enum values:
 *   1 = console
 *   2 = arcade
 *   3 = platform (generic)
 *   4 = operating_system  → maps to PC
 *   5 = portable_console
 */
export type IgdbPlatformType = PlatformType;

export interface IgdbPlatform {
  abbreviation?: string;
  id: number;
  name: string;

  /**
   * See IgdbPlatformType for values.
   */
  platform_type?: IgdbPlatformType;
}

export enum PlatformFamily {
  Playstation = 1,
  Xbox = 2,
  Sega = 3,
  Linux = 4,
  Nintendo = 5,
}

/**
 * IGDB region enum values:
 *   1=Europe  2=North America  3=Australia  4=New Zealand
 *   5=Japan   6=China          7=Asia       8=Worldwide
 *   9=Korea   10=Brazil
 */
export type IgdbRegion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | number;

export interface IgdbReleaseDate {
  /**
   * Unix timestamp (seconds). Present when IGDB has a precise date.
   */
  date?: number;

  /**
   * Human-readable date string from IGDB (e.g. "Apr 23, 2019", "2020 Q3").
   */
  human?: string;

  id: number;
  platform: IgdbPlatform;
  region?: IgdbRegion;
}

/**
 * IGDB language object nested inside language_supports.
 * id corresponds to the stable IDs in the IGDB_LANGUAGES registry.
 */
export interface IgdbLanguageEntry {
  id: number;
  locale?: string;
  name: string;
  native_name?: string;
}

/**
 * language_support_type enum:
 *   1 = audio
 *   2 = subtitles
 *   3 = interface
 */
export type IgdbLanguageSupportType = 1 | 2 | 3 | number;

export interface IgdbLanguageSupport {
  id: number;
  language: IgdbLanguageEntry;
  language_support_type?: IgdbLanguageSupportType;
}

/**
 * IGDB age_rating organization (the certifying authority)
 */
export type IgdbAgeRatingOrganization = `${AgeRatingOrganization}`;

/**
 * IGDB age_rating rating (globally-unique numeric enum across all authorities):
 *
 * PEGI:  1=3   2=7   3=12  4=16  5=18
 * ESRB:  6=RP  7=EC  8=E   9=E10+  10=T  11=M  12=AO
 * CERO:  13=A  14=B  15=C  16=D    17=Z
 * USK:   18=0  19=6  20=12  21=16  22=18
 * ACB:   34=G  35=PG 36=M  37=MA15+  38=R18+  39=RC
 */
export type IgdbAgeRatingValue = number;

export interface IgdbAgeRating {
  id: number;

  /**
   * Authority identifier. See IgdbAgeRatingOrganization.
   */
  organization: IgdbAgeRatingOrganization;

  /**
   * Numeric rating value. See IgdbAgeRatingValue.
   */
  rating_category: IgdbAgeRatingValue;

  synopsis?: string;
}

/**
 * IGDB `category` enum values:
 *   0 = main_game
 *   1 = dlc_addon
 *   2 = expansion
 *   3 = bundle
 *   4 = standalone_expansion
 *   5 = mod
 *   6 = episode
 *   7 = season
 *   8 = remake
 *   9 = remaster
 *  10 = expanded_game
 *  11 = port
 *  12 = fork
 */
export type IgdbGameType = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | number;

/**
 * IGDB `status` enum values (game-level release status):
 *   0 = released
 *   2 = alpha
 *   3 = beta
 *   4 = early_access
 *   5 = offline
 *   6 = cancelled
 *   7 = rumoured
 *   8 = delisted
 */
export type IgdbGameStatus = 0 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | number;

/**
 * A game's entry at another service, a store such as Steam or a site, as
 * IGDB lists it. `external_game_source` names the service (see
 * IGDB_STEAM_EXTERNAL_GAME_SOURCE); it replaces the deprecated `category`
 * (#926).
 */
export interface IgdbExternalGame {
  external_game_source?: number;
  id: number;

  /** The game's id at that service, such as a Steam app id. */
  uid?: string;
}

export interface IgdbGame {
  age_ratings?: IgdbAgeRating[];

  /**
   * The bundles IGDB lists the game in. A bundle names no contents of its
   * own, so the link is read from the game's side (#1394).
   */
  bundles?: number[];

  collections?: IgdbNamedEntity[];
  cover?: IgdbCover;
  external_games?: IgdbExternalGame[];

  /**
   * Unix timestamp
   */
  first_release_date?: number;

  /** The game's main franchise. `franchises` lists only its others. */
  franchise?: IgdbNamedEntity;

  franchises?: IgdbNamedEntity[];
  game_status?: IgdbGameStatus;
  game_type?: IgdbGameType;
  genres?: IgdbNamedEntity[];
  id: number;
  involved_companies?: IgdbInvolvedCompany[];
  language_supports?: IgdbLanguageSupport[];
  name: string;

  /**
   * Populated on DLC (category 1) and expansion (category 2).
   */
  parent_game?: number;

  platforms?: IgdbPlatform[];
  release_dates?: IgdbReleaseDate[];
  summary?: string;
  themes?: IgdbNamedEntity[];
  total_rating?: number;
  total_rating_count?: number;
  url?: string;

  /**
   * Populated on standalone expansion (category 4) and version entries.
   */
  version_parent?: number;
}
