/**
 * Test-only entrypoint: `@bge/gateway-driver-boardgamegeek/testing`.
 *
 * What the BoardGameGeek plugin's test entry needs to answer from the
 * driver's recorded upstream fixtures instead of reaching BGG (#1084). Kept
 * out of `src/index.ts` so the shipped plugin never carries it.
 */
export { bggFixtureFetch } from './lib/testing/bgg-fixture-fetch';

/** The folder name the fixtures take beside a plugin's test entry. */
export const BGG_FIXTURES_DIRNAME = 'fixtures';
