/**
 * Test-only entrypoint: `@bge/gateway-driver-igdb/testing`.
 *
 * What the IGDB plugin's test entry needs to answer from the driver's
 * recorded upstream fixtures instead of reaching IGDB or Twitch, and the
 * franchise the plugin's coordinator e2e runs the driver contract on (#1084).
 * Kept out of `src/index.ts` so the shipped plugin never carries it.
 */
export { PARITY_FRANCHISE_EXTERNAL_ID } from './lib/testing/family-games-cases';
export { igdbFixtureFetch } from './lib/testing/igdb-fixture-fetch';

/** The folder name the fixtures take beside a plugin's test entry. */
export const IGDB_FIXTURES_DIRNAME = 'fixtures';
