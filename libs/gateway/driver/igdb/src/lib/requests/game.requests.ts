import { InvalidExternalIdError } from '@boardgamesempire/gateway-driver-contract';
import type { IGDBClient, IgdbRequest } from '../client/igdb-client.interface';
import { GameType } from '../constants';
import { IGDB_FAMILY_PREFIX } from '../mappers/game.mapper';
import { resolveLanguageIds } from '../mappers/language.mapper';
import type { IgdbGame, IgdbSearchNarrowing } from '../types';
import { IGDB_LIST_PAGE_SIZE } from './vocabulary.requests';

const GAMES_ENDPOINT = '/games';

/**
 * Fields sufficient to populate GameSearchData (lean search result row).
 * cover.url is included here so image URLs are available without a second
 * round-trip during search streaming.
 */
export const GAME_SEARCH_FIELDS = [
  'cover.url',
  // A game's ids at other services; its Steam app becomes a cross-reference (#926).
  'external_games.external_game_source',
  'external_games.uid',
  'first_release_date',
  'game_status',
  'game_type',
  'id',
  'language_supports.language.*',
  'name',
  'parent_game',
  'platforms.abbreviation',
  'platforms.name',
  'platforms.platform_type',
  'summary',
  'total_rating',
  'url',
  'version_parent',
] as const;

/**
 * Superset of GAME_SEARCH_FIELDS carrying all relational data needed by the
 * import worker to upsert a complete game record in one pass.
 */
export const GAME_FETCH_FIELDS = [
  ...GAME_SEARCH_FIELDS,
  'age_ratings.organization',
  'age_ratings.rating_category',
  'age_ratings.synopsis',
  'bundles',
  'collections.id',
  'collections.name',
  // The main franchise: `franchises` lists only the others (#1395).
  'franchise.id',
  'franchise.name',
  'franchises.id',
  'franchises.name',
  'franchises.url',
  'genres.id',
  'genres.name',
  'involved_companies.company.id',
  'involved_companies.company.name',
  'involved_companies.company.websites.url',
  'involved_companies.developer',
  'involved_companies.publisher',
  'themes.id',
  'themes.name',
  'release_dates.id',
  'release_dates.date',
  'release_dates.human',
  'release_dates.region',
  'release_dates.platform.id',
  'release_dates.platform.name',
  'release_dates.platform.abbreviation',
  'release_dates.platform.platform_type',
  'total_rating_count',
] as const;

/** Updates are never requested: IGDB's patches aren't games to import (#1396). */
const NOT_AN_UPDATE = `game_type != ${GameType.Update}`;

/**
 * Escapes a user-supplied search term for the apicalypse `search "<q>"` clause.
 *
 * The builder interpolates the raw string between double quotes, so an
 * unescaped `"` closes the string early — turning a valid query into an IGDB
 * 400 (and, worse, allowing arbitrary apicalypse clauses to be injected).
 * Backslashes are escaped first so the quote-escaping backslash can't itself
 * be consumed.
 */
function escapeSearchQuery(query: string): string {
  return query.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Search IGDB for games matching a query string, narrowed to the game types,
 * platform types and first release dates `narrowing` names.
 *
 * `version_parent = null` excludes alternate versions (regional, GOTY, etc.)
 * from search results — they clutter results without adding meaningful
 * information at the search stage.
 */
export function searchGamesRequest(
  query: string,
  limit = 20,
  offset = 0,
  locale?: string,
  narrowing: IgdbSearchNarrowing = {},
): IgdbRequest<IgdbGame[]> {
  const clauses = [`version_parent = null & ${NOT_AN_UPDATE}`];

  if (narrowing.gameTypes) {
    clauses.push(`game_type = (${narrowing.gameTypes.join(',')})`);
  }

  if (narrowing.platformTypes) {
    clauses.push(`platforms.platform_type = (${narrowing.platformTypes.join(',')})`);
  }

  if (narrowing.releasedBetween) {
    clauses.push(releasedBetweenClause(narrowing.releasedBetween));
  }

  if (narrowing.undatedOnly) {
    clauses.push('first_release_date = null');
  }

  if (narrowing.datedOnly) {
    clauses.push('first_release_date != null');
  }

  return (client: IGDBClient, signal: AbortSignal) => {
    const builder = client.fields(GAME_SEARCH_FIELDS).search(escapeSearchQuery(query));
    return includeLanguageFilter(builder, locale, clauses.join(' & '))
      .limit(limit)
      .offset(offset)
      .request<IgdbGame>(GAMES_ENDPOINT, signal)
      .then((response) => response.data);
  };
}

/**
 * The first release dates a search asks for. Parenthesized whole when it
 * also asks for games with none, so the `|` can't reach the clauses beside it.
 */
function releasedBetweenClause({
  from,
  before,
  orUnknown,
}: NonNullable<IgdbSearchNarrowing['releasedBetween']>): string {
  const bounds = [
    ...(from === undefined ? [] : [`first_release_date >= ${from}`]),
    ...(before === undefined ? [] : [`first_release_date < ${before}`]),
  ];

  if (!orUnknown) {
    return bounds.join(' & ');
  }

  const range = bounds.length > 1 ? `(${bounds.join(' & ')})` : bounds.join('');

  return `(${range} | first_release_date = null)`;
}

/**
 * Applies the mandatory `whereQuery` (e.g. `id = '...'`) and, when a locale
 * resolves to known IGDB language IDs, an additional language-support filter.
 *
 * The `whereQuery` is always preserved: an unmapped locale (e.g. 'fr-CA',
 * 'en-AU') simply contributes no language clause. Previously an empty language
 * result short-circuited and dropped `whereQuery` entirely, which let the
 * mandatory id/parent_game filter fall away — fetching an arbitrary game or
 * returning unrelated expansions.
 */
function includeLanguageFilter(builder: IGDBClient, locale?: string, whereQuery?: string): IGDBClient {
  const languageIds = locale ? resolveLanguageIds(locale) : [];

  const clauses = [whereQuery];
  if (languageIds.length > 0) {
    clauses.push(`(language_supports.language = (${languageIds.join(',')}) | language_supports.language = null)`);
  }

  const where = clauses.filter(Boolean).join(' & ');

  return where ? builder.where(where) : builder;
}

/**
 * The IGDB id an external ID names. Throws unless it's a positive integer,
 * written in digits as IGDB gives it: the external ID comes from a user's
 * request (#1067), and IGDB's query language doesn't escape what's put into
 * a `where` clause. A spelling `Number` would also read, such as `0x10`,
 * `1e3` or ` 16`, is refused rather than asked for under another id. The
 * refusal is an InvalidExternalIdError, so a fetch can answer it NOT_FOUND (#970).
 */
export function parseIgdbExternalId(externalId: string): number {
  const id = Number(externalId);
  if (!/^[1-9]\d*$/.test(externalId) || !Number.isSafeInteger(id)) {
    throw new InvalidExternalIdError(`Invalid IGDB externalId: '${externalId}' — expected positive integer`);
  }

  return id;
}

/**
 * Fetch a single game by its IGDB numeric id, returning full GameData fields.
 * A malformed id throws here, when the request is built, before any call.
 */
export function fetchGameRequest(externalId: string, locale?: string): IgdbRequest<IgdbGame[]> {
  const id = parseIgdbExternalId(externalId);

  return (client: IGDBClient, signal: AbortSignal) => {
    const builder = client.fields(GAME_FETCH_FIELDS);
    return includeLanguageFilter(builder, locale, `id = '${id}' & ${NOT_AN_UPDATE}`)
      .limit(1)
      .request<IgdbGame>(GAMES_ENDPOINT, signal)
      .then((response) => response.data);
  };
}

/**
 * Fetch several games by their IGDB numeric ids in one query, returning full
 * GameData fields: `where id = (1,2)`, with a limit of as many rows as ids,
 * since IGDB answers 10 when none is given. Updates are left out, as a single
 * fetch leaves them (#1396), so an id naming one has no row in the answer. The
 * caller keeps the ids distinct and their number within IGDB's limit of 500.
 * A malformed id throws here, when the request is built, before any call; the
 * driver answers it NOT_FOUND and leaves it out first (#928, #970).
 */
export function fetchGamesRequest(externalIds: readonly string[], locale?: string): IgdbRequest<IgdbGame[]> {
  const ids = externalIds.map(parseIgdbExternalId);

  return (client: IGDBClient, signal: AbortSignal) => {
    const builder = client.fields(GAME_FETCH_FIELDS);
    return includeLanguageFilter(builder, locale, `id = (${ids.join(',')}) & ${NOT_AN_UPDATE}`)
      .limit(ids.length)
      .request<IgdbGame>(GAMES_ENDPOINT, signal)
      .then((response) => response.data);
  };
}

/**
 * One page of the expansions and DLC of a base game, by id so the pages
 * neither overlap nor skip a game, as many as IGDB answers at once (#1092).
 * The driver asks for the next page until one comes back short.
 *
 * The combined `parent_game | version_parent` filter captures DLC, expansions
 * and standalone expansions. Standalone expansions use `parent_game` too (514
 * of 515 in #660's sample of IGDB's standalone expansions, 2026-11-18), and the
 * `version_parent` half catches the rest and the games IGDB records as versions
 * of the base game (its own term for `version_parent`) (#658). Updates are left
 * out (#1396).
 *
 * A malformed base id throws here, when the request is built, before any call.
 */
export function fetchExpansionsRequest(
  baseExternalId: string,
  offset: number,
  locale?: string,
): IgdbRequest<IgdbGame[]> {
  const id = parseIgdbExternalId(baseExternalId);

  return (client: IGDBClient, signal: AbortSignal) => {
    const builder = client.fields(GAME_SEARCH_FIELDS);

    return includeLanguageFilter(
      builder,
      locale,
      `(parent_game = '${id}' | version_parent = '${id}') & ${NOT_AN_UPDATE}`,
    )
      .sort('id', 'asc')
      .limit(IGDB_LIST_PAGE_SIZE)
      .offset(offset)
      .request<IgdbGame>(GAMES_ENDPOINT, signal)
      .then((response) => response.data);
  };
}

/** The IGDB resources a family's external id can name, which `IGDB_FAMILY_PREFIX` spells (#1395). */
type IgdbFamilyResource = keyof typeof IGDB_FAMILY_PREFIX;

const IGDB_FAMILY_RESOURCES = ['franchise', 'collection'] as const satisfies readonly IgdbFamilyResource[];

/**
 * The resource and the IGDB id a family's external id names: `franchise:` or
 * `collection:` followed by an id `parseIgdbExternalId` accepts (#1395). The
 * external id comes from a user's request and IGDB's query language doesn't
 * escape what is put into a `where` clause, so anything else throws (#1450).
 */
export function parseIgdbFamilyExternalId(externalId: string): { id: number; resource: IgdbFamilyResource } {
  for (const resource of IGDB_FAMILY_RESOURCES) {
    const prefix = IGDB_FAMILY_PREFIX[resource];

    if (externalId.startsWith(prefix)) {
      try {
        return { resource, id: parseIgdbExternalId(externalId.slice(prefix.length)) };
      } catch {
        break;
      }
    }
  }

  throw new Error(
    `Invalid IGDB family externalId: '${externalId}' — expected 'franchise:' or 'collection:' and a positive integer`,
  );
}

/**
 * The `where` clause for the games of a family, which the page and its count
 * share so they can't disagree about what the family holds. A franchise's
 * games are those whose main franchise it is, which IGDB keeps in `franchise`,
 * and those listing it among `franchises` (#1395). A collection's are those
 * listing it in `collections`. Updates are left out (#1396), and the whole is
 * wrapped by `includeLanguageFilter`, as the expansions' is (#1450).
 */
function familyGamesWhere(familyExternalId: string): string {
  const { resource, id } = parseIgdbFamilyExternalId(familyExternalId);

  return resource === 'franchise'
    ? `(franchise = ${id} | franchises = (${id})) & ${NOT_AN_UPDATE}`
    : `collections = (${id}) & ${NOT_AN_UPDATE}`;
}

/**
 * One page of the games in a family, by id so the pages neither overlap nor
 * skip a game, as the expansions' are (#1092). A malformed family id throws
 * here, when the request is built, before any call (#1450).
 */
export function fetchFamilyGamesRequest(
  familyExternalId: string,
  limit: number,
  offset: number,
  locale?: string,
): IgdbRequest<IgdbGame[]> {
  const where = familyGamesWhere(familyExternalId);

  return (client: IGDBClient, signal: AbortSignal) =>
    includeLanguageFilter(client.fields(GAME_SEARCH_FIELDS), locale, where)
      .sort('id', 'asc')
      .limit(limit)
      .offset(offset)
      .request<IgdbGame>(GAMES_ENDPOINT, signal)
      .then((response) => response.data);
}

/**
 * How many games a family has, by the clause its page is asked with, so the
 * total counts every page (#1450). A malformed family id throws here, when the
 * request is built, before any call.
 */
export function countFamilyGamesRequest(familyExternalId: string, locale?: string): IgdbRequest<number> {
  const where = familyGamesWhere(familyExternalId);

  return (client: IGDBClient, signal: AbortSignal) =>
    includeLanguageFilter(client, locale, where).count(GAMES_ENDPOINT, signal);
}
