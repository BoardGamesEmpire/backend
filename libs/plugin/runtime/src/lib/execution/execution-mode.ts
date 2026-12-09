import type { PluginExecutionMode } from '@bge/database';
import { PluginCategory, PluginNotRunningReason } from '@bge/database';

/**
 * The categories whose plugins can run in a separate process (#197), and so
 * do unless a server admin's override says otherwise: DataGateway, whose
 * driver proxy reaches the plugin's process. The policy reads it through
 * `SEPARATE_PROCESS_CATEGORIES_TOKEN`, so a spec can name a category without
 * the shipped set changing (#579).
 */
export const SEPARATE_PROCESS_CATEGORIES: ReadonlySet<PluginCategory> = new Set<PluginCategory>([
  PluginCategory.DataGateway,
]);

/**
 * Injection token for the categories that can run apart. The module supplies
 * `SEPARATE_PROCESS_CATEGORIES`.
 */
export const SEPARATE_PROCESS_CATEGORIES_TOKEN = Symbol('SEPARATE_PROCESS_CATEGORIES_TOKEN');

/**
 * What the policy knows about one plugin's execution mode (#197). `effective`
 * is the mode the server runs it in and is never stored. `requested` is the
 * author's wish from the manifest, `null` when the manifest is silent.
 * `override` is the server admin's choice, `null` when none is set.
 */
export interface ExecutionModeReading {
  readonly effective: PluginExecutionMode;
  readonly override: PluginExecutionMode | null;
  readonly requested: PluginExecutionMode | null;
}

/**
 * The oldest Node.js major that can run a plugin in a separate process (#197).
 * Below it, `--permission` has no `--allow-net`, so the network would stay
 * open to the child.
 */
export const SEPARATE_PROCESS_MIN_NODE_MAJOR = 25;

/**
 * Injection token for the Node.js version this process runs. The module
 * supplies `process.versions.node`; a spec names another to stand in for an
 * older or newer runtime (#197).
 */
export const NODE_VERSION_TOKEN = Symbol('NODE_VERSION_TOKEN');

/**
 * Why a process on Node.js `nodeVersion` can't run a plugin in a separate
 * process, or `null` when it can (#197). A version whose major can't be read
 * is taken as one that can't: the skip is visible, and a quiet run without
 * the permission flags is not.
 */
export function separateProcessRuntimeFault(nodeVersion: string): PluginNotRunningReason | null {
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '', 10);

  return Number.isInteger(major) && major >= SEPARATE_PROCESS_MIN_NODE_MAJOR
    ? null
    : PluginNotRunningReason.SeparateProcessUnavailable;
}
