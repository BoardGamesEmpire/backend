import { FixtureDriver, fixturePlugin } from './fixture-driver.js';

/**
 * The e2e suite's data-gateway plugin (#1083): the fixture driver as it is.
 * The suite bundles it with esbuild, places it under a plugins root as an
 * install would, and has the built coordinator load it.
 */
export default fixturePlugin((context) => new FixtureDriver(context));
