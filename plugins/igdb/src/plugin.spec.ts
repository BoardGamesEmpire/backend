import { IgdbDriver } from '@bge/gateway-driver-igdb';
import type { DataGatewayDriver, DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { firstValueFrom, toArray } from 'rxjs';
import { createIgdbPlugin } from './plugin.js';

const TOKEN_HOST = 'id.twitch.tv';
const TOKEN_BODY = JSON.stringify({ access_token: 'token-1', expires_in: 3600, token_type: 'bearer' });

const FIRST = { clientId: 'first-id-7f3a9c', clientSecret: 'first-secret-c41e07' };
const SECOND = { clientId: 'second-id-b81d42', clientSecret: 'second-secret-9a2f56' };

interface FakeOptions {
  /** What the token endpoint answers: a token unless it says otherwise. */
  readonly tokenStatus?: number;
}

/** A plugin context whose secrets are whatever `secrets` holds now, as the server's are after a server admin saves one. */
function fakeContext(secrets: Record<string, string>, options: FakeOptions = {}) {
  const logged: string[] = [];
  const record = (message: string): void => void logged.push(message);

  const fetch = createFakeFetch(({ url }) =>
    url.hostname === TOKEN_HOST
      ? { status: options.tokenStatus ?? 200, statusText: 'Answer', body: TOKEN_BODY }
      : { body: '[]' },
  );

  const context = {
    actor: { current: () => null },
    config: { current: () => ({}), unit: async () => ({}) },
    events: { emit: () => undefined },
    http: { fetch },
    logger: { debug: record, error: record, info: record, warn: record },
    pluginId: 'plugin-id',
    secrets: { current: () => secrets, unit: async () => secrets },
    slug: 'boardgamesempire.data-gateway-igdb',
  } satisfies PluginContext;

  return { context, fetch, logged };
}

async function driverFactoryOf(context: PluginContext, version = '0.1.0'): Promise<DataGatewayDriverFactory> {
  const plugin = createIgdbPlugin({ version, fetchOf: (given) => given.http.fetch });

  // The plugin factory's product is the driver factory a data-gateway plugin hands the server.
  return (await plugin(context)) as DataGatewayDriverFactory;
}

const searchOnce = (driver: DataGatewayDriver, query: string) =>
  firstValueFrom(driver.searchGames({ correlationId: 'search', query }).pipe(toArray()));

const clientIdsOf = (fetch: ReturnType<typeof fakeContext>['fetch']) =>
  fetch.requests
    .filter((request) => request.url.hostname !== TOKEN_HOST)
    .map((request) => request.headers['client-id']);

describe('createIgdbPlugin', () => {
  afterEach(() => jest.restoreAllMocks());

  it('each call of the driver factory returns a new driver (#1084)', async () => {
    const { context } = fakeContext({ ...FIRST });
    const build = await driverFactoryOf(context);

    // The server disposes every driver it is handed, so two calls must not share one (#1083).
    expect(await build()).not.toBe(await build());
  });

  it('Ping reports the version it was built with (#1084)', async () => {
    const { context } = fakeContext({ ...FIRST });
    const build = await driverFactoryOf(context, '4.5.6');

    const ping = await firstValueFrom((await build()).ping({ correlationId: 'ping' }));

    expect(ping.gatewayVersion).toBe('4.5.6');
  });

  it('a pair changed after the driver was built is the one the next request sends (#1084)', async () => {
    const secrets = { ...FIRST };
    const { context, fetch } = fakeContext(secrets);
    const driver = await (await driverFactoryOf(context))();

    await searchOnce(driver, 'Hollow');
    Object.assign(secrets, SECOND);
    await searchOnce(driver, 'Hollow');

    expect(clientIdsOf(fetch)).toEqual([FIRST.clientId, SECOND.clientId]);
  });

  it('a request with no clientId secret fails naming the secret and no value (#1084)', async () => {
    const secrets: Record<string, string> = { ...FIRST };
    const { context, fetch, logged } = fakeContext(secrets);
    const driver = await (await driverFactoryOf(context))();

    // The server withholds a secret it can't decrypt (#1688), so it can vanish under a running driver.
    delete secrets['clientId'];
    const requestsBefore = fetch.requests.length;
    const results = await searchOnce(driver, 'Hollow');

    const failure = results.find((result) => result.status === proto.ResultStatus.RESULT_STATUS_ERROR);

    expect(failure?.message).toContain('clientId');
    expect(failure?.message).not.toContain('undefined');
    expect(failure?.message).not.toContain(FIRST.clientId);
    expect(logged.join('\n')).not.toContain(FIRST.clientId);
    expect(logged.join('\n')).not.toContain(FIRST.clientSecret);
    expect(fetch.requests).toHaveLength(requestsBefore);
  });

  it('a build with no clientSecret secret fails naming the secret and no value (#1084)', async () => {
    const { context, fetch, logged } = fakeContext({ clientId: FIRST.clientId });
    const build = await driverFactoryOf(context);

    const failure = await Promise.resolve(build()).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('clientSecret');
    expect((failure as Error).message).not.toContain(FIRST.clientId);
    expect(logged.join('\n')).not.toContain(FIRST.clientId);
    expect(fetch.requests).toHaveLength(0);
  });

  it('the driver factory awaits start(), so a refused token fails the build (#1084)', async () => {
    const { context } = fakeContext({ ...FIRST }, { tokenStatus: 401 });
    const build = await driverFactoryOf(context);

    await expect(build()).rejects.toThrow('Failed to obtain IGDB access token: 401');
  });

  it('a build whose start() fails disposes the driver it made (#1084)', async () => {
    const dispose = jest.spyOn(IgdbDriver.prototype, 'dispose');
    const { context } = fakeContext({ ...FIRST }, { tokenStatus: 401 });
    const build = await driverFactoryOf(context);

    await expect(build()).rejects.toThrow();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('a build that succeeds does not dispose the driver it returns (#1084)', async () => {
    const dispose = jest.spyOn(IgdbDriver.prototype, 'dispose');
    const { context } = fakeContext({ ...FIRST });
    const build = await driverFactoryOf(context);

    await build();

    expect(dispose).not.toHaveBeenCalled();
  });
});
