import { describeThrown } from '@bge/logger';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import type { Logger } from '@nestjs/common';
import { pluginDisposeOf } from './plugin-dispose-of';

export interface DisposePluginInput {
  /** Runs `work` as the plugin: its actor, never the authority of whatever caused the drop (#1686). */
  readonly asPlugin: <T>(reason: string, work: () => T) => T;

  readonly logger: Logger;
  readonly product: unknown;
  readonly slug: string;
}

/**
 * Runs a plugin product's `dispose` hook, if it has one, as the plugin and
 * under a bound (#1686), finding the hook there too. The server drops its copy of the plugin whatever
 * happens, so this never rejects: a hook that throws or never settles, or a product whose `dispose`
 * cannot be read, within
 * `PLUGIN_DISPOSE_TIMEOUT_MS` is logged at warn and left behind.
 */
export async function disposePlugin({ slug, product, asPlugin, logger }: DisposePluginInput): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<'timed-out'>((resolve) => {
    // Unref'd: a hook that never settles must not hold a shutting-down process open.
    timer = setTimeout(() => resolve('timed-out'), PLUGIN_DISPOSE_TIMEOUT_MS).unref();
  });

  try {
    const outcome = await Promise.race([
      // The lookup runs inside the bound and the plugin's scope too: a product
      // is the plugin's own object, and reading `dispose` off it can run its
      // code (a getter, a Proxy trap) and throw (#1686).
      asPlugin('plugin-dispose', async () => {
        await pluginDisposeOf(product)?.();

        return 'done' as const;
      }),
      bound,
    ]);

    if (outcome === 'timed-out') {
      logger.warn(
        `Plugin '${slug}' did not finish its dispose hook within ${PLUGIN_DISPOSE_TIMEOUT_MS} ms; ` +
          'dropping it without waiting',
      );
    }
  } catch (err) {
    logger.warn(`Plugin '${slug}' threw from its dispose hook: ${describeThrown(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
