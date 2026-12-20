import { BGG_FIXTURES_DIRNAME, bggFixtureFetch } from '@bge/gateway-driver-boardgamegeek/testing';
import { fileURLToPath } from 'node:url';
import { createBoardGameGeekPlugin } from '../plugin.js';

/**
 * The plugin over BoardGameGeek's recorded answers instead of BoardGameGeek,
 * for the coordinator e2e (#1084). The e2e places this file as `dist/index.js`
 * with the recordings in `fixtures/` beside `dist`, and nothing else differs
 * from the shipped plugin.
 */
export default createBoardGameGeekPlugin({
  version: __PLUGIN_VERSION__,
  fetchOf: () => bggFixtureFetch(fileURLToPath(new URL(`../${BGG_FIXTURES_DIRNAME}/`, import.meta.url))),
});
