/**
 * BoardGameGeek XML API 2 thing types (used as `type` parameter on the
 * search and thing endpoints, and as `type` on returned items).
 *
 * @see https://boardgamegeek.com/wiki/page/BGG_XML_API2
 */
export enum BggThingType {
  BoardGame = 'boardgame',
  BoardGameExpansion = 'boardgameexpansion',
  BoardGameAccessory = 'boardgameaccessory',
  VideoGame = 'videogame',
  RpgItem = 'rpgitem',
  RpgIssue = 'rpgissue',
}

/**
 * The `type` search gives an RPG line, such as the Dungeon Crawler Carl RPG.
 * It isn't a thing type: BGG numbers an RPG line as a family, so `/thing`
 * never answers for one (#1567).
 */
export const BGG_RPG_LINE_TYPE = 'rpg';

/** What a search can keep: things by their type, and RPG lines (#1575). */
export type BggSearchType = BggThingType | typeof BGG_RPG_LINE_TYPE;

/**
 * BGG link `type` values embedded inside thing responses.
 *
 * Links carry the relational data — categories, mechanics, families,
 * designers, artists, publishers, and inter-game references (expansions,
 * implementations, integrations, compilations). Every link points at
 * another BGG item by its bare number.
 */
export enum BggLinkType {
  BoardGameCategory = 'boardgamecategory',
  BoardGameMechanic = 'boardgamemechanic',
  BoardGameFamily = 'boardgamefamily',
  BoardGameExpansion = 'boardgameexpansion',
  BoardGameImplementation = 'boardgameimplementation',
  BoardGameIntegration = 'boardgameintegration',
  BoardGameCompilation = 'boardgamecompilation',
  BoardGameDesigner = 'boardgamedesigner',
  BoardGameArtist = 'boardgameartist',
  BoardGamePublisher = 'boardgamepublisher',
  BoardGameVersion = 'boardgameversion',

  /** A game names its accessories outbound, and an accessory names its games inbound (#1580). */
  BoardGameAccessory = 'boardgameaccessory',
  Language = 'language',
  RpgMechanic = 'rpgmechanic',

  /** A line's items name it outbound, and the line names them inbound (#1576). */
  Rpg = 'rpg',
  RpgCategory = 'rpgcategory',
  RpgDesigner = 'rpgdesigner',
  RpgArtist = 'rpgartist',
  RpgPublisher = 'rpgpublisher',
}

/**
 * Synthetic edition key emitted by the BGG mapper when the thing endpoint
 * returns no version data. The import worker treats this as a sentinel —
 * see GameRelease.editionKey resolution rules.
 */
export const DEFAULT_EDITION_KEY = 'default';

/**
 * BGG `name` types. A thing typically has one primary and zero or more
 * alternate names (translations / regional editions).
 */
export enum BggNameType {
  Primary = 'primary',
  Alternate = 'alternate',
}

/**
 * The thing types a game search asks for: board games and their expansions.
 * RPG items and accessories are products, and video games aren't imported
 * through this gateway. RPG lines are games too, but no thing type names them
 * (#1575).
 */
export const DEFAULT_BGG_SEARCH_TYPES: readonly BggThingType[] = [
  BggThingType.BoardGame,
  BggThingType.BoardGameExpansion,
] as const;

/**
 * Default page-size for search and expansion-batch queries. BGG does not
 * paginate search results server-side, but limiting client-side keeps
 * payloads manageable.
 */
export const DEFAULT_SEARCH_LIMIT = 20;

/**
 * Maximum thing IDs per batched thing.query call. BGG accepts large ID
 * lists but throttles aggressively; 20 is a safe per-call ceiling. A call
 * for RPG lines keeps to it too (#1575).
 */
export const MAX_THINGS_PER_BATCH = 20;
