import { IGDB_FIXTURES_DIRNAME, igdbFixtureFetch } from '@bge/gateway-driver-igdb/testing';
import { fileURLToPath } from 'node:url';
import { createIgdbPlugin } from '../plugin.js';
import { expiringTokenFetch } from './expiring-token.js';

/**
 * The plugin over IGDB's recorded answers instead of IGDB and Twitch, for the
 * coordinator e2e (#1084). The e2e places this file as `dist/index.js` with
 * the recordings in `fixtures/` beside `dist`, and nothing else differs from
 * the shipped plugin. A query that asks to expire the token plays out a
 * token refresh whose starting call ends first (see `expiringTokenFetch`);
 * every other request is answered as recorded.
 */
export default createIgdbPlugin({
  version: __PLUGIN_VERSION__,
  fetchOf: (context) =>
    expiringTokenFetch({
      context,
      recorded: igdbFixtureFetch(fileURLToPath(new URL(`../${IGDB_FIXTURES_DIRNAME}/`, import.meta.url))),
    }),
});
