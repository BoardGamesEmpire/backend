import { onSupportedNode } from '@bge/plugin/testing';

/**
 * The coordinator runs every data-gateway plugin in a separate process
 * (#197), which needs Node.js 25 or later. On an older Node it skips each
 * one, so no spec here could reach a plugin: each spec file's suite runs
 * through this, and on an older Node it skips and says why.
 */
export const describeOnSupportedNode = onSupportedNode('the coordinator runs its plugins in separate processes');
