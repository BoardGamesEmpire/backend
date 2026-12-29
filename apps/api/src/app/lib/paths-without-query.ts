import { APP_SIGN_IN_START_PATH } from '@bge/auth';
import { CHAT_REACTION_PATH, OFFERED_GAMES_PATH } from '@bge/event';
import {
  GAME_EXPANSIONS_PATH,
  GAME_FAMILIES_PATH,
  GAME_SEARCH_PATH,
  PRODUCT_SEARCH_PATH,
  PRODUCTS_FOR_GAME_PATH,
} from '@bge/game-search';
import { ADMIN_HOUSEHOLDS_PATH } from '@bge/household';
import { buildRequestSerializer } from '@bge/logger';
import { MEDIA_STREAM_ROUTE_PATH } from '@bge/media';
import { STEAM_RETURN_PATH } from '@bge/upstream-account';
import { USER_SEARCH_PATH } from '@bge/user';

/**
 * Request paths, or route patterns, whose query string reaches neither a log
 * line nor a trace span.
 *
 * - The Steam sign-in's return carries the SteamID in its query, and
 *   unlinking deletes the SteamID, so it must not stay behind in either (#935).
 * - App sign-in's start carries a link ticket in its query. A start refused
 *   before the ticket is read, or held back by the rate limit, leaves the
 *   ticket unspent, and whoever reads the logs or traces could spend it
 *   before the app retries (#1049).
 * - The media stream's signed URL carries its signature in its query, and
 *   whoever reads the logs or traces could fetch the file with it until the
 *   URL expires (#1973).
 * - A search of games, of products, of users, of an event's offered games or of
 *   the households carries what someone searches for in its query, a person's
 *   name among it, and an Admin can follow the request log while the server
 *   runs (#876). A game's products, expansions and families name the game
 *   someone is looking at, so they are withheld with the searches (#1574).
 */
export const PATHS_WITHOUT_QUERY: readonly string[] = [
  STEAM_RETURN_PATH,
  APP_SIGN_IN_START_PATH,
  MEDIA_STREAM_ROUTE_PATH,
  GAME_SEARCH_PATH,
  GAME_EXPANSIONS_PATH,
  GAME_FAMILIES_PATH,
  PRODUCT_SEARCH_PATH,
  PRODUCTS_FOR_GAME_PATH,
  USER_SEARCH_PATH,
  OFFERED_GAMES_PATH,
  ADMIN_HOUSEHOLDS_PATH,
];

/**
 * Route patterns whose last path segment reaches neither a log line nor a
 * trace span. A request to one is logged and traced by its path with
 * `[withheld]` there, and without the query and the decoded parameters, which
 * repeat the segment.
 *
 * - A reaction's route ends in the emoji the caller chose, and no log line
 *   holds one (#1548).
 */
export const PATHS_WITHOUT_LAST_SEGMENT: readonly string[] = [CHAT_REACTION_PATH];

/** The request log's `req` serializer, withholding what the two lists name. */
export const requestSerializer = buildRequestSerializer({
  pathsWithoutLastSegment: PATHS_WITHOUT_LAST_SEGMENT,
  pathsWithoutQuery: PATHS_WITHOUT_QUERY,
});
