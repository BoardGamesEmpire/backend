/**
 * Test-only entrypoint: `@bge/plugin/testing`.
 *
 * Kept out of `src/index.ts` so a spec's fixtures are not reachable from
 * application code. The specs of this library and of the coordinator's
 * DataGateway plugin host fork the bundle this builds, one copy for both
 * (#197).
 */

export { buildPluginChild } from './lib/separate-process/testing/build-child.fixture';
