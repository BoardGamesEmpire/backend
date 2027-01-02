import type { DataGatewayDriver, DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { firstValueFrom, toArray } from 'rxjs';
import { createBoardGameGeekPlugin } from './plugin.js';

/** What BGG answers a search that matches nothing. */
const NO_RESULTS = '<items total="0" termsofuse="https://boardgamegeek.com/xmlapi/termsofuse"></items>';

const FIRST_KEY = 'first-key-7f3a9c';
const SECOND_KEY = 'second-key-b81d42';

/** A plugin context whose secrets are whatever `secrets` holds now, as the server's are after a server admin saves one. */
function fakeContext(secrets: Record<string, string>) {
  const logged: string[] = [];
  const record = (message: string): void => void logged.push(message);

  const fetch = createFakeFetch(() => ({ body: NO_RESULTS }));

  const context = {
    actor: { current: () => null },
    config: { current: () => ({}), unit: async () => ({}) },
    events: { emit: () => undefined },
    http: { fetch },
    logger: { debug: record, error: record, info: record, warn: record },
    pluginId: 'plugin-id',
    secrets: { current: () => secrets, unit: async () => secrets },
    slug: 'boardgamesempire.data-gateway-boardgamegeek',
  } satisfies PluginContext;

  return { context, fetch, logged };
}

async function driverFactoryOf(context: PluginContext, version = '0.1.0'): Promise<DataGatewayDriverFactory> {
  const plugin = createBoardGameGeekPlugin({ version, fetchOf: (given) => given.http.fetch });
  // The plugin factory's product is the driver factory a data-gateway plugin hands the server.
  const product = (await plugin(context)) as DataGatewayDriverFactory;

  return product;
}

const searchOnce = (driver: DataGatewayDriver, query: string) =>
  firstValueFrom(driver.searchGames({ correlationId: 'search', query }).pipe(toArray()));

describe('createBoardGameGeekPlugin', () => {
  it('each call of the driver factory returns a new driver (#1084)', async () => {
    const { context } = fakeContext({ apiKey: FIRST_KEY });
    const build = await driverFactoryOf(context);

    // The server disposes every driver it is handed, so two calls must not share one (#1083).
    expect(await build()).not.toBe(await build());
  });

  it('Ping reports the version it was built with (#1084)', async () => {
    const { context } = fakeContext({ apiKey: FIRST_KEY });
    const build = await driverFactoryOf(context, '4.5.6');

    const ping = await firstValueFrom((await build()).ping({ correlationId: 'ping' }));

    expect(ping.gatewayVersion).toBe('4.5.6');
  });

  it('a key changed after the driver was built is the one the next request sends (#1084)', async () => {
    const secrets = { apiKey: FIRST_KEY };
    const { context, fetch } = fakeContext(secrets);
    const driver = await (await driverFactoryOf(context))();

    await searchOnce(driver, 'Tzolk');
    secrets.apiKey = SECOND_KEY;
    await searchOnce(driver, 'Tzolk');

    expect(fetch.requests.map((request) => request.headers['Authorization'])).toEqual([
      `Bearer ${FIRST_KEY}`,
      `Bearer ${SECOND_KEY}`,
    ]);
  });

  it('a request with no apiKey secret fails naming the secret and no value (#1084)', async () => {
    const secrets: Record<string, string> = { apiKey: FIRST_KEY };
    const { context, fetch, logged } = fakeContext(secrets);
    const driver = await (await driverFactoryOf(context))();
    await searchOnce(driver, 'Tzolk');

    // The server withholds a secret it can't decrypt (#1688), so it can vanish under a running driver.
    delete secrets['apiKey'];
    const requestsBefore = fetch.requests.length;
    const results = await searchOnce(driver, 'Tzolk');

    const failure = results.find((result) => result.status === proto.ResultStatus.RESULT_STATUS_ERROR);

    expect(failure?.message).toContain('apiKey');
    expect(failure?.message).not.toContain('undefined');
    expect(failure?.message).not.toContain(FIRST_KEY);
    expect(logged.join('\n')).not.toContain(FIRST_KEY);
    expect(fetch.requests).toHaveLength(requestsBefore);
  });

  it('an empty apiKey secret fails like a missing one, instead of sending an empty bearer token (#1084)', async () => {
    const { context, fetch } = fakeContext({ apiKey: '' });
    const driver = await (await driverFactoryOf(context))();

    const results = await searchOnce(driver, 'Tzolk');

    expect(results.find((result) => result.message?.includes('apiKey'))).toBeDefined();
    expect(fetch.requests).toHaveLength(0);
  });
});
