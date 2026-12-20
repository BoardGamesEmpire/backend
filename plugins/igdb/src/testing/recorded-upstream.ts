import { IGDB_FIXTURES_DIRNAME, igdbFixtureFetch } from '@bge/gateway-driver-igdb/testing';
import { fileURLToPath } from 'node:url';
import { createIgdbPlugin } from '../plugin.js';

/**
 * The plugin over IGDB's recorded answers instead of IGDB and Twitch, for the
 * coordinator e2e (#1084). The e2e places this file as `dist/index.js` with
 * the recordings in `fixtures/` beside `dist`, and nothing else differs from
 * the shipped plugin.
 */
export default createIgdbPlugin({
  version: __PLUGIN_VERSION__,
  fetchOf: () => igdbFixtureFetch(fileURLToPath(new URL(`../${IGDB_FIXTURES_DIRNAME}/`, import.meta.url))),
});
