import { SEPARATE_PROCESS_MIN_NODE_MAJOR, separateProcessRuntimeFault } from '@bge/plugin';
import { describe } from '@jest/globals';

/**
 * The coordinator runs every data-gateway plugin in a separate process
 * (#197), which needs Node.js 25 or later. On an older Node it skips each
 * one, so no spec here could reach a plugin. Each spec file's suite runs
 * through this: on an older Node it skips, and says why on stderr, which Jest
 * keeps for a file whose tests all skip.
 */
export function describeOnSupportedNode(name: string, suite: () => void): void {
  if (separateProcessRuntimeFault(process.versions.node) === null) {
    describe(name, suite);
    return;
  }

  process.stderr.write(
    `Skipping '${name}' (#197): the coordinator runs its plugins in separate processes, which need ` +
      `Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} or later, and this is ${process.version}\n`,
  );
  describe.skip(name, suite);
}
