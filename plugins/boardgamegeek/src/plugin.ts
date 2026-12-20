import { BoardGameGeekDriver } from '@bge/gateway-driver-boardgamegeek';
import type { DataGatewayDriverFactory, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import type { PluginContext, PluginFactory } from '@boardgamesempire/plugin-contract';

export interface BoardGameGeekPluginOptions {
  /** How the plugin reaches BoardGameGeek: the context's scoped HTTP client, or recorded answers in a test (#1084). */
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
 * each request, and failing here, keeps a request from going out as
 * `Bearer undefined` (#1084).
 */
export function requiredSecret(context: PluginContext, name: string): string {
  const value = context.secrets.current()[name];

  if (value === undefined || value === '') {
    throw new Error(`The '${name}' secret is not set`);
  }

  return value;
}

/**
 * BoardGameGeek as a data-gateway plugin (#1084). Its product is the driver
 * factory the server calls each time it needs a driver. Each call returns a
 * new driver, because the server disposes every driver it is handed.
 *
 * The driver reads the API key from the context on every request, never
 * copying it at build, so a key a server admin saves reaches a running driver.
 */
export function createBoardGameGeekPlugin(options: BoardGameGeekPluginOptions): PluginFactory {
  return (context: PluginContext): DataGatewayDriverFactory =>
    () =>
      new BoardGameGeekDriver({
        apiKey: () => requiredSecret(context, 'apiKey'),
        fetch: options.fetchOf(context),
        logger: context.logger,
        version: options.version,
      });
}
