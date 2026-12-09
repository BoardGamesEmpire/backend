/**
 * Test-only entrypoint: `@bge/plugin/testing`.
 *
 * Kept out of `src/index.ts` so a spec's fixtures are not reachable from
 * application code. The specs of this library, of the coordinator's
 * DataGateway plugin host and of the coordinator's e2e suite share these, so
 * each is written once (#197).
 */

export { buildPluginChild } from './lib/separate-process/testing/build-child.fixture';
export { singleProcessSource } from './lib/separate-process/testing/single-process-source.fixture';
export type { SingleProcessSourceInput } from './lib/separate-process/testing/single-process-source.fixture';
export { onSupportedNode } from './lib/separate-process/testing/supported-node.fixture';
export type { DescribeOnSupportedNode } from './lib/separate-process/testing/supported-node.fixture';
