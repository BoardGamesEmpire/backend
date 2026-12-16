import { APP_SIGN_IN_START_PATH } from '@bge/auth';
import { STEAM_RETURN_PATH } from '@bge/upstream-account';

/**
 * Request paths whose query string reaches neither a log line nor a trace
 * span.
 *
 * - The Steam sign-in's return carries the SteamID in its query, and
 *   unlinking deletes the SteamID, so it must not stay behind in either (#935).
 * - App sign-in's start carries a link ticket in its query. A start refused
 *   before the ticket is read, or held back by the rate limit, leaves the
 *   ticket unspent, and whoever reads the logs or traces could spend it
 *   before the app retries (#1049).
 */
export const PATHS_WITHOUT_QUERY: readonly string[] = [STEAM_RETURN_PATH, APP_SIGN_IN_START_PATH];
