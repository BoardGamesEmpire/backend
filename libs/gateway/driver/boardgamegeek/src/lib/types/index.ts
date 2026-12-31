import type { BggFamilyId, BggThingId, BggVersionId } from '../bgg-id';
import type { BggLinkType, BggNameType, BggThingType } from '../constants';

export type { BggFamilyId, BggId, BggIdScheme, BggThingId, BggVersionId } from '../bgg-id';

/**
 * Shapes returned by the BoardGameGeek XML API 2, as `parseThings` and
 * `parseSearch` read them. Only fields requested or consumed by BGE are
 * typed here. The full schema is documented at:
 *
 * @see https://boardgamegeek.com/wiki/page/BGG_XML_API2
 */

/**
 * Text as BGG sent it: still entity-encoded, and never turned into a number
 * or a boolean, so a game titled "007" keeps its name (#863). The mappers
 * pass it through `decodeText` or `decodeDescription` before sending it
 * (#716).
 */
export type BggText = string;

/**
 * `name` element. A thing carries one primary name and zero or more
 * alternate names (translations / regional editions).
 */
export interface BggName {
  /**
   * Sort index used by BGG to alphabetize titles (ignoring leading articles).
   * Optional because BGG does not always populate it on alternate names.
   */
  sortindex?: number;

  type: BggNameType | string;
  value: BggText;
}

/**
 * `link` element. Represents a relationship to another BGG thing
 * (category, mechanic, designer, expansion, etc.).
 */
export interface BggLink {
  /**
   * BGG's bare number. The link's type doesn't always say which scheme numbers
   * it (a family's member links are typed `boardgamefamily`, and name things),
   * so the code that reads the link adds the scheme (#1567).
   */
  id: number;

  /**
   * BGG returns `inbound="true"` when the link points back at this thing
   * from the related thing — used to distinguish "this game IS an expansion
   * of X" (inbound=true) from "this game HAS X as an expansion"
   * (inbound undefined / false). The string as BGG sent it.
   */
  inbound?: string;

  type: BggLinkType | string;

  /** Absent when BGG sends a link with no `value` attribute. */
  value?: BggText;
}

/**
 * Aggregated community ratings nested inside `BggStatistics`.
 * All values are optional — BGG omits them for unrated items.
 */
export interface BggRatings {
  /**
   * Raw average rating (1.0–10.0).
   */
  average?: number;

  /**
   * Community-voted complexity (1.0–5.0).
   */
  averageweight?: number;

  /**
   * Bayesian-adjusted rating used for the BGG ranking.
   */
  bayesaverage?: number;

  /**
   * Number of users who voted on complexity.
   */
  numweights?: number;

  /**
   * Total number of user ratings on file.
   */
  usersrated?: number;
}

export interface BggStatistics {
  ratings?: BggRatings;
}

/**
 * Item returned by the `/thing` endpoint.
 *
 * `links` and `names` are absent when the answer has no such element.
 */
export interface BggThing {
  /** A magazine issue's publication date, `YYYY-MM-DD`: BGG gives it no year (#1576). */
  datepublished?: string;

  description?: BggText;
  id: BggThingId;
  image?: string;

  /**
   * Relational links — categories, mechanics, designers, expansions, etc.
   */
  links?: BggLink[];

  maxplayers?: number;
  maxplaytime?: number;
  minage?: number;
  minplayers?: number;
  minplaytime?: number;

  /**
   * Primary + alternate names, each with its type, in the order BGG sent
   * them. Consumers pick the entry with `type === 'primary'` for display,
   * falling back to the first entry, since BGG's order is no promise
   * (#1082). An alternate name of "0" is kept (#863).
   */
  names?: BggName[];

  /**
   * BGG `playingtime` is the canonical play-time. `minplaytime`
   * and `maxplaytime` are sometimes populated for variable-length games.
   */
  playingtime?: number;

  /**
   * Community statistics. Only populated when the request was made with
   * `stats=1`.
   */
  statistics?: BggStatistics;

  thumbnail?: string;
  type: BggThingType | string;

  /**
   * Populated when the thing endpoint is called with `versions=1`.
   * Absent or empty when the request did not request versions or when
   * the underlying thing has no published versions on BGG.
   */
  versions?: BggVersion[];

  yearpublished?: number;
}

/**
 * Item returned by the `/search` endpoint.
 *
 * Search results are intentionally lean — only enough data to render a
 * search result card client-side and trigger a follow-up `thing` query
 * for full details.
 *
 * An RPG line is numbered as a family, and every other item as a thing
 * (#1567).
 */
export interface BggSearchItem<Id extends BggFamilyId | BggThingId = BggFamilyId | BggThingId> {
  id: Id;

  /**
   * The name search matched, which can be an alternate one. A search result
   * carries a single `name` element rather than an array.
   */
  name?: BggText;

  type: BggThingType | string;
  yearpublished?: number;
}

/** A search item that is an RPG line, which `/family` answers for (#1575). */
export type BggRpgLineSearchItem = BggSearchItem<BggFamilyId>;

/** A search item `/thing` can answer for. */
export type BggThingSearchItem = BggSearchItem<BggThingId>;

export interface BggSearchResult {
  /** Absent when nothing matched: BGG's answer has no `<item>` (#967). */
  items?: BggSearchItem[];

  total: number;
}

/**
 * `version` element returned when the thing endpoint is called with
 * `versions=1`. Each version represents a published edition of the
 * underlying boardgame thing.
 *
 * The `links` array carries language and publisher associations specific
 * to this edition. BGG returns `0` as the sentinel for unknown numeric
 * fields (yearpublished, dimensions) — consumers must coerce.
 */
export interface BggVersion {
  depth: number;

  /**
   * What an RPG book's version says of itself, as `format`, `isbn10`,
   * `isbn13`, `pagecount` and its pictures do. BGG sends an empty value, or a
   * `0` page count, for what it doesn't know (#1576).
   */
  description?: BggText;

  format?: BggText;
  id: BggVersionId;
  image?: string;
  isbn10?: string;
  isbn13?: string;
  length: number;
  links: BggLink[];
  name: BggText;
  pagecount?: number;

  /** Empty when BGG knows none. */
  productcode: BggText;

  thumbnail?: string;
  type: BggThingType | string;
  weight: number;
  width: number;
  yearpublished: number;
}

/**
 * A family in a `/family` answer: its id, its primary name as BGG sent it
 * (a "<Prefix>: <name>" text, still entity-encoded), and the ids of the games
 * it lists, deduplicated and in BGG's order. A family whose prefix is no
 * series or universe has no member ids, though BGG lists some: the answer
 * keeps only what the driver may send (#1395, #1450). BGG gives a member's
 * link a type that doesn't tell a game from an accessory, so a member id may
 * be a thing that is no game.
 */
export interface BggFamily {
  id: BggFamilyId;

  /** The ids of its member games. Empty when its prefix is no series or universe. */
  memberIds: BggThingId[];

  /** Empty when the answer gave none. */
  name: BggText;
}

/**
 * An RPG line, such as the Dungeon Crawler Carl RPG: a family BGG types
 * `rpg`, which stands for the whole RPG and is a game here (#1575). A
 * `BggFamily` is another thing, a group of games. The line's items, its
 * books and accessories, are left out: they are no part of the game, and a
 * large line lists over a thousand. BGG gives a line no year, player counts,
 * play time or rating.
 */
export interface BggRpgLine {
  description?: BggText;
  id: BggFamilyId;
  image?: string;

  /** Its `rpgmechanic` links, empty when it has none. */
  mechanics: BggLink[];

  /** As a thing's: absent when the answer has no such element. */
  names?: BggName[];

  thumbnail?: string;
}

/**
 * A user in a `/user` answer, as BGG wrote it. BGG answers a name it doesn't
 * know with a `<user>` element that has an empty `id`, which reads as no user
 * (#1226).
 */
export interface BggUser {
  id: string;
  name: string;
}
