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

const started = async (fetch: FakeFetch, logger = silent): Promise<IgdbDriver> => {
  const driver = new IgdbDriver({
    fetch,
    credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
    version: '0.0.0-test',
    logger,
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

  it('names the throttled search by its correlationId in the log, without its text (#876)', async () => {
    const warn = jest.fn();
    const driver = await started(throttled(), { ...silent, warn });

    await firstValueFrom(driver.searchGames({ correlationId: 'corr-1', query: 'sekret-text' }).pipe(toArray()));

    expect(warn).toHaveBeenCalledWith('searchGames was throttled by IGDB for correlationId=corr-1');
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('sekret-text'));
  });

  it('answers a fetch RATE_LIMITED with the configured wait, and no game', async () => {
    const driver = await started(throttled());

    await expect(firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '14593' }))).resolves.toEqual({
      correlationId: 'c',
      status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
      retryAfterMs: 1,
    });
  });

  // The one query is throttled, so every id in it is asked for again later (#928).
  it('answers each id of a batched fetch RATE_LIMITED with the configured wait, and a malformed one NOT_FOUND', async () => {
    const fetch = throttled();
    const driver = await started(fetch);

    await expect(
      firstValueFrom(
        driver.fetchGames({ correlationId: 'c', externalIds: ['14593', '1942', 'not-a-number'] }).pipe(toArray()),
      ),
    ).resolves.toEqual([
      expect.objectContaining({ externalId: 'not-a-number', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND }),
      {
        correlationId: 'c',
        externalId: '14593',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 1,
      },
      {
        correlationId: 'c',
        externalId: '1942',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 1,
      },
    ]);
    expect(fetch.requests.filter(({ url }) => url.host === 'api.igdb.com')).toHaveLength(2);
  });

  it('answers an expansion list RATE_LIMITED with the configured wait, alone', async () => {
    const driver = await started(throttled());

    await expect(
      firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '14593' }).pipe(toArray())),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
    ]);
  });

  // The count's 429 is the family page's: the page that already answered is
  // dropped, so no game goes out with no total behind it (#1450).
  it("answers a family's page RATE_LIMITED, alone, when the count is throttled after the page answered", async () => {
    const fetch = createFakeFetch(({ url }) => {
      if (url.host !== 'api.igdb.com') {
        return { body: TOKEN };
      }

      return url.pathname.endsWith('/count')
        ? { status: 429, statusText: 'Too Many Requests' }
        : { body: JSON.stringify([{ id: 9001, name: 'Game', game_type: 0 }]) };
    });
    const driver = await started(fetch);

    await expect(
      firstValueFrom(
        driver
          .fetchFamilyGames({ correlationId: 'c', familyExternalId: 'franchise:7', limit: 20, offset: 0 })
          .pipe(toArray()),
      ),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
    ]);
  });

  it("answers a family's page RATE_LIMITED, alone, when the page is throttled", async () => {
    const driver = await started(throttled());

    await expect(
      firstValueFrom(
        driver
          .fetchFamilyGames({ correlationId: 'c', familyExternalId: 'collection:7', limit: 20, offset: 0 })
          .pipe(toArray()),
      ),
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

    // An outage isn't about one game: it errors the stream, so no id reads as
    // not found and the failing upstream isn't reported healthy (#928, #970).
    it('error a batched fetch', async () => {
      const driver = await started(igdbAnswering({ status: 500, statusText: 'Internal Server Error' }));

      await expect(
        firstValueFrom(driver.fetchGames({ correlationId: 'c', externalIds: ['14593', '1942'] }).pipe(toArray())),
      ).rejects.toThrow();
    });

    it('answer a malformed external id NOT_FOUND (#970)', async () => {
      const driver = await started(throttled());

      await expect(
        firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'not-a-number' })),
      ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
    });
  });
});
