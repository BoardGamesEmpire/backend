import { IgdbDriver } from '@bge/gateway-driver-igdb';
import type { DataGatewayDriverFactory, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import type { PluginContext, PluginFactory } from '@boardgamesempire/plugin-contract';

export interface IgdbPluginOptions {
  /** How the plugin reaches IGDB and Twitch: the context's scoped HTTP client, or recorded answers in a test (#1084). */
  readonly fetchOf: (context: PluginContext) => UpstreamFetch;

  /** The version Ping reports: the plugin manifest's, so a new version of the plugin is interviewed again. */
  readonly version: string;
}

/**
 * The secret `name`, as the server holds it now. Fails naming the secret when
 * it isn't there or is empty, and never quotes a value.
 *
 * The server withholds a secret it can't decrypt (#1688), and a server admin
 * can clear one, so a secret can be gone while the driver runs. Reading it on
 * each use, and failing here, keeps a request from going out with `undefined`
 * for a client ID or secret (#1084).
 */
export function requiredSecret(context: PluginContext, name: string): string {
  const value = context.secrets.current()[name];

  if (value === undefined || value === '') {
    throw new Error(`The '${name}' secret is not set`);
  }

  return value;
}

/**
 * IGDB as a data-gateway plugin (#1084). Its product is the driver factory
 * the server calls each time it needs a driver. Each call returns a new
 * driver, because the server disposes every driver it is handed.
 *
 * The factory is async: the driver fetches its first access token from Twitch
 * in `start()`, and a token Twitch refuses fails the build, so the server sees
 * a plugin that can't reach IGDB instead of a driver that fails every call.
 * The driver reads the client ID and secret from the context as one pair on
 * each use, so a pair a server admin saves reaches a running driver.
 */
export function createIgdbPlugin(options: IgdbPluginOptions): PluginFactory {
  return (context: PluginContext): DataGatewayDriverFactory =>
    async () => {
      const driver = new IgdbDriver({
        credentials: () => ({
          clientId: requiredSecret(context, 'clientId'),
          clientSecret: requiredSecret(context, 'clientSecret'),
        }),
        fetch: options.fetchOf(context),
        logger: context.logger,
        version: options.version,
      });

      try {
        await driver.start();
      } catch (error) {
        // The server never sees this driver, so nothing else would let it go.
        driver.dispose();

        throw error;
      }

      return driver;
    };
}
