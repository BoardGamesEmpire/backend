import type { PluginProcess, ProcessSource } from '@bge/plugin';
import { PluginProcessExitedError } from '@bge/plugin';

/** The source of each driver factory that stands for a data-gateway plugin in a separate process. */
const sources = new WeakMap<object, ProcessSource>();

/** Records that `product` reaches its plugin's separate process through `source` (#197). */
export function reachesItsProcessThrough(product: object, source: ProcessSource): void {
  sources.set(product, source);
}

/** The process `source` answers now, or null while it answers none. */
export function heldProcess(source: ProcessSource): PluginProcess | null {
  try {
    return source.current();
  } catch (err) {
    if (err instanceof PluginProcessExitedError) {
      return null;
    }

    throw err;
  }
}

/**
 * Whether `product` stands for a data-gateway plugin whose separate process
 * is gone now (#197): between a crash and the next process's load, or once
 * the server has let go of it. False for anything else, a product that runs
 * in this process included, which never goes on its own.
 */
export function hasNoProcessNow(product: unknown): boolean {
  const source = typeof product === 'function' ? sources.get(product) : undefined;

  return source !== undefined && heldProcess(source) === null;
}
