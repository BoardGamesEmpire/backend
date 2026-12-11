import { describe } from '@jest/globals';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR, separateProcessRuntimeFault } from '../../execution/execution-mode';

/** Describes a suite that runs only on a Node.js that can run a plugin's separate process. */
export type DescribeOnSupportedNode = (name: string, suite: () => void) => void;

/**
 * A `describe` for suites that run plugins in separate processes (#197),
 * which need Node.js 25 or later. On an older Node each suite skips and says
 * why on stderr, which Jest keeps for a file whose tests all skip, so a run
 * below the supported major never skips in silence. `why` says what the
 * suites do that needs it, as a clause: "they fork the plugin child bundle".
 */
export function onSupportedNode(why: string): DescribeOnSupportedNode {
  return (name, suite) => {
    if (separateProcessRuntimeFault(process.versions.node) === null) {
      describe(name, suite);
      return;
    }

    process.stderr.write(
      `Skipping '${name}': ${why}, which needs Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} ` +
        `or later, and this is ${process.version}\n`,
    );
    describe.skip(name, suite);
  };
}
