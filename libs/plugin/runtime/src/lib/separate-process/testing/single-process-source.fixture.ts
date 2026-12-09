import { PluginProcessExitedError } from '../../context/context.errors';
import type { PluginProcess } from '../plugin-process';
import type { ProcessSource, SnapshotRefreshRelay } from '../process-source';

export interface SingleProcessSourceInput {
  readonly pluginProcess: PluginProcess;

  /** Pushes the plugin's refreshed settings and secrets to the process, until the source is disposed. */
  readonly refreshes?: SnapshotRefreshRelay;

  readonly slug: string;
}

/**
 * For specs: the source of a plugin that runs in one process for as long as
 * it is loaded (#197), whose generation never changes. The server never
 * registers one; it registers the supervisor's source, which starts the
 * process again after a crash. Disposing it stops the refreshes and
 * disposes the process. From then on `current` throws
 * `PluginProcessExitedError`, so what stands for the plugin answers as it
 * would for a process that has exited, and sends nothing to one that is
 * shutting down.
 */
export function singleProcessSource({ pluginProcess, refreshes, slug }: SingleProcessSourceInput): ProcessSource {
  let disposal: Promise<void> | null = null;

  refreshes?.forwardTo(() => pluginProcess.pushSnapshot());

  return {
    current: () => {
      if (disposal !== null) {
        throw new PluginProcessExitedError(slug);
      }

      return pluginProcess;
    },
    generation: () => 1,
    slug,
    dispose: () => {
      if (disposal === null) {
        refreshes?.stop();
        disposal = pluginProcess.dispose();
      }

      return disposal;
    },
  };
}
