import { describeThrown } from '@bge/logger';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import type { Logger } from '@nestjs/common';
import { pluginDisposeOf } from './plugin-dispose-of';
import type { RunAsPlugin } from './run-as-plugin';
import { disposeHookWarning, settleWithin } from './within-bound';

export interface DisposePluginInput {
  /** Runs `work` as the plugin: its actor, never the authority of whatever caused the drop (#1686). */
  readonly asPlugin: RunAsPlugin;

  readonly logger: Logger;
  readonly product: unknown;
  readonly slug: string;
}

/**
 * Runs a plugin product's `dispose` hook, if it has one, as the plugin and
 * under `PLUGIN_DISPOSE_TIMEOUT_MS` (#1686), and finds the hook there too.
 * The server drops its copy of the plugin whatever happens, so this never
 * rejects: a hook that throws or doesn't settle in time, or a product whose
 * `dispose` can't be read, is logged at warn and left behind.
 */
export async function disposePlugin({ slug, product, asPlugin, logger }: DisposePluginInput): Promise<void> {
  // The lookup runs inside the bound and the plugin's scope too: a product
  // is the plugin's own object, and reading `dispose` off it can run its
  // code (a getter, a Proxy trap) and throw (#1686).
  const wait = await settleWithin(
    () => asPlugin('plugin-dispose', async () => pluginDisposeOf(product)?.()),
    PLUGIN_DISPOSE_TIMEOUT_MS,
  );
  // Rendered as the plugin too: reading what the hook threw can run the
  // plugin's code, a `message` getter or a Proxy, as reading `dispose` can.
  const warning = asPlugin('plugin-dispose', () =>
    disposeHookWarning(`Plugin '${slug}'`, wait, PLUGIN_DISPOSE_TIMEOUT_MS, describeThrown),
  );

  if (warning !== null) {
    logger.warn(warning);
  }
}
