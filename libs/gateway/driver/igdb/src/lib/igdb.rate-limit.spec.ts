import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import type { FakeFetch, FakeFetchReply } from '@boardgamesempire/gateway-driver-contract-testing';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { firstValueFrom } from 'rxjs';
import { toArray } from 'rxjs/operators';
import { IgdbDriver } from './igdb.driver';

const TOKEN = JSON.stringify({ access_token: 'token', expires_in: 3600, token_type: 'bearer' });

const silent: DriverLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** A fetch that hands out a token, and answers every IGDB query with `reply`. */
const igdbAnswering = (reply: FakeFetchReply): FakeFetch =>
  createFakeFetch(({ url }) => (url.host === 'api.igdb.com' ? reply : { body: TOKEN }));

const started = async (fetch: FakeFetch): Promise<IgdbDriver> => {
  const driver = new IgdbDriver({
    fetch,
    clientId: 'id',
    clientSecret: 'secret',
    version: '0.0.0-test',
    logger: silent,
    timing: { rateLimitRetryMs: 1 },
  });
  await driver.start();

  return driver;
};

const throttled = () => igdbAnswering({ status: 429, statusText: 'Too Many Requests' });

// A 429 the caller's one retry can't absorb is throttled, not an error, so
// the server waits IGDB's configured wait and asks again (#1770).
describe('IgdbDriver when IGDB throttles past its retry (#1770)', () => {
  it('answers a search RATE_LIMITED with the configured wait, then SOURCE_DONE', async () => {
    const fetch = throttled();
    const driver = await started(fetch);

    await expect(
      firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray())),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
    ]);
    expect(fetch.requests.filter(({ url }) => url.host === 'api.igdb.com')).toHaveLength(2);
  });

  it('answers a fetch RATE_LIMITED with the configured wait, and no game', async () => {
    const driver = await started(throttled());

    await expect(firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '14593' }))).resolves.toEqual({
      correlationId: 'c',
      status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
      retryAfterMs: 1,
    });
  });

  it('answers an expansion list RATE_LIMITED with the configured wait, alone', async () => {
    const driver = await started(throttled());

    await expect(
      firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '14593' }).pipe(toArray())),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
    ]);
  });

  describe('other failures', () => {
    it('still answer a search and a fetch ERROR', async () => {
      const driver = await started(igdbAnswering({ status: 500, statusText: 'Internal Server Error' }));

      await expect(
        firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray())),
      ).resolves.toEqual([expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR })]);
      await expect(
        firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '14593' })),
      ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_ERROR });
    });

    it('answer a malformed external id NOT_FOUND (#970)', async () => {
      const driver = await started(throttled());

      await expect(
        firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'not-a-number' })),
      ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
    });
  });
});
