import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { firstValueFrom } from 'rxjs';
import { toArray } from 'rxjs/operators';
import { BoardGameGeekDriver } from './boardgamegeek.driver';

const silent: DriverLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type DriverOptions = ConstructorParameters<typeof BoardGameGeekDriver>[0];

const driverOver = (fetch: DriverOptions['fetch'], logger = silent) =>
  new BoardGameGeekDriver({
    fetch,
    apiKey: () => 'test-key',
    version: '0.0.0-test',
    logger,
    timing: { rateLimitRetryMs: 1 },
  });

/** Every 429 names no wait, so the caller retries after its own 1ms, and is refused again. */
const alwaysThrottled = () => createFakeFetch(() => ({ status: 429, statusText: 'Too Many Requests' }));

/** A 429 asking for longer than the caller's 30-second cap, which it doesn't retry. */
const throttledPastTheCap = () =>
  createFakeFetch(() => ({ status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '120' } }));

const search = (driver: BoardGameGeekDriver) =>
  firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray()));

const fetchGame = (driver: BoardGameGeekDriver) =>
  firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'thing:13' }));

const fetchFamilyGames = (driver: BoardGameGeekDriver) =>
  firstValueFrom(
    driver
      .fetchFamilyGames({ correlationId: 'c', familyExternalId: 'family:60542', limit: 20, offset: 0 })
      .pipe(toArray()),
  );

const fetchGames = (driver: BoardGameGeekDriver) =>
  firstValueFrom(
    driver.fetchGames({ correlationId: 'c', externalIds: ['thing:13', 'thing:14', 'not-a-number'] }).pipe(toArray()),
  );

const fetchExpansions = (driver: BoardGameGeekDriver) =>
  firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()));

const searchProducts = (driver: BoardGameGeekDriver) =>
  firstValueFrom(driver.searchProducts({ correlationId: 'c', query: 'catan', productKinds: [] }).pipe(toArray()));

const fetchProduct = (driver: BoardGameGeekDriver) =>
  firstValueFrom(driver.fetchProduct({ correlationId: 'c', externalId: 'thing:13' }));

// A 429 the caller's one retry can't absorb is throttled, not an error, so
// the server waits and asks again rather than read it as a failure (#1770).
describe('BoardGameGeekDriver when BGG throttles past its retry (#1770)', () => {
  describe('a 429 on the retry', () => {
    it('answers a search RATE_LIMITED with the wait it used, then SOURCE_DONE', async () => {
      const fetch = alwaysThrottled();

      await expect(search(driverOver(fetch))).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
      expect(fetch.requests).toHaveLength(2);
    });

    it('names the throttled search by its correlationId in the log, without its text (#876)', async () => {
      const warn = jest.fn();

      await search(driverOver(alwaysThrottled(), { ...silent, warn }));

      expect(warn).toHaveBeenCalledWith('searchGames was throttled by BGG for correlationId=c');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('catan'));
    });

    it('answers a fetch RATE_LIMITED with the wait it used, and no game', async () => {
      await expect(fetchGame(driverOver(alwaysThrottled()))).resolves.toEqual({
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 1,
      });
    });

    // The one call is throttled, so every id in it is asked for again later (#928).
    it('answers each id of a batched fetch RATE_LIMITED with the wait it used, and a malformed one NOT_FOUND', async () => {
      const fetch = alwaysThrottled();

      const answers = await fetchGames(driverOver(fetch));

      expect(answers).toEqual([
        expect.objectContaining({ externalId: 'not-a-number', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND }),
        {
          correlationId: 'c',
          externalId: 'thing:13',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 1,
        },
        {
          correlationId: 'c',
          externalId: 'thing:14',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 1,
        },
      ]);
      expect(fetch.requests).toHaveLength(2);
    });

    // Things and RPG lines are two calls, so one throttled call says nothing of the other's ids (#1575).
    it("answers a throttled call's own ids RATE_LIMITED, and the other call's with their games", async () => {
      const fetch = createFakeFetch(({ url }) =>
        url.pathname.endsWith('/family')
          ? { body: '<items termsofuse=""><item type="rpg" id="7"><name type="primary" value="Dread"/></item></items>' }
          : { status: 429, statusText: 'Too Many Requests' },
      );

      const answers = await firstValueFrom(
        driverOver(fetch)
          .fetchGames({ correlationId: 'c', externalIds: ['thing:7', 'family:7'] })
          .pipe(toArray()),
      );

      expect(answers).toHaveLength(2);
      expect(answers).toContainEqual({
        correlationId: 'c',
        externalId: 'thing:7',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 1,
      });
      expect(answers).toContainEqual(
        expect.objectContaining({
          externalId: 'family:7',
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: expect.objectContaining({ title: 'Dread' }),
        }),
      );
    });

    it('answers an expansion list RATE_LIMITED with the wait it used, alone', async () => {
      await expect(fetchExpansions(driverOver(alwaysThrottled()))).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
      ]);
    });

    it("answers a family's page RATE_LIMITED with the wait it used, alone (#1450)", async () => {
      await expect(fetchFamilyGames(driverOver(alwaysThrottled()))).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1 },
      ]);
    });
  });

  describe('products (#1576)', () => {
    it('answers a product search RATE_LIMITED, then SOURCE_DONE', async () => {
      await expect(searchProducts(driverOver(alwaysThrottled()))).resolves.toEqual([
        {
          correlationId: 'c',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 1,
          filteredAfterPaging: false,
        },
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, filteredAfterPaging: false },
      ]);
    });

    it('answers a game’s products with a lone RATE_LIMITED frame', async () => {
      const driver = driverOver(alwaysThrottled());
      const request = { correlationId: 'c', gameExternalId: 'family:17181', limit: 20, offset: 0, productKinds: [] };

      await expect(firstValueFrom(driver.fetchProductsForGame(request).pipe(toArray()))).resolves.toEqual([
        {
          correlationId: 'c',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 1,
          filteredAfterPaging: false,
        },
      ]);
    });

    it('answers a product fetch RATE_LIMITED with the wait BGG asked for', async () => {
      await expect(fetchProduct(driverOver(throttledPastTheCap()))).resolves.toEqual({
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 120_000,
      });
    });
  });

  describe('a Retry-After past the cap', () => {
    it('answers a search RATE_LIMITED with the wait BGG asked for, then SOURCE_DONE', async () => {
      const fetch = throttledPastTheCap();

      await expect(search(driverOver(fetch))).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 120_000 },
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
      expect(fetch.requests).toHaveLength(1);
    });

    it('answers a fetch RATE_LIMITED with the wait BGG asked for', async () => {
      await expect(fetchGame(driverOver(throttledPastTheCap()))).resolves.toEqual({
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 120_000,
      });
    });

    it('answers each id of a batched fetch RATE_LIMITED with the wait BGG asked for (#928)', async () => {
      const answers = await fetchGames(driverOver(throttledPastTheCap()));

      expect(answers.filter(({ status }) => status === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED)).toEqual([
        expect.objectContaining({ externalId: 'thing:13', retryAfterMs: 120_000 }),
        expect.objectContaining({ externalId: 'thing:14', retryAfterMs: 120_000 }),
      ]);
    });

    // The import waits as long as the throttled ids asked before it asks for the failed call's again (#1575).
    it('still answers the throttled call with its wait when the other call fails and errors the stream', async () => {
      const fetch = createFakeFetch(({ url }) =>
        url.pathname.endsWith('/family')
          ? { status: 503, statusText: 'Service Unavailable' }
          : { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '60' } },
      );
      const answers: proto.FetchGamesResponse[] = [];

      await expect(
        driverOver(fetch)
          .fetchGames({ correlationId: 'c', externalIds: ['thing:5', 'family:118267'] })
          .forEach((answer) => answers.push(answer)),
      ).rejects.toMatchObject({ status: 503 });

      expect(answers).toEqual([
        {
          correlationId: 'c',
          externalId: 'thing:5',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 60_000,
        },
      ]);
    });

    it('answers an expansion list RATE_LIMITED with the wait BGG asked for', async () => {
      await expect(fetchExpansions(driverOver(throttledPastTheCap()))).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 120_000 },
      ]);
    });
  });

  describe('other failures', () => {
    const failing = () => createFakeFetch(() => ({ status: 500, statusText: 'Internal Server Error' }));

    it('still answer a search ERROR', async () => {
      const frames = await search(driverOver(failing()));

      expect(frames.map(({ status }) => status)).toEqual([proto.ResultStatus.RESULT_STATUS_ERROR]);
    });

    it('still answer a fetch ERROR', async () => {
      await expect(fetchGame(driverOver(failing()))).resolves.toMatchObject({
        status: proto.ResultStatus.RESULT_STATUS_ERROR,
      });
    });

    // An outage isn't about one game: it errors the stream, so no id reads as
    // not found and the failing upstream isn't reported healthy (#928, #970).
    it('error a batched fetch', async () => {
      await expect(fetchGames(driverOver(failing()))).rejects.toThrow();
    });

    it('answer a malformed external id NOT_FOUND on a fetch and ERROR on an expansion fetch (#970)', async () => {
      const driver = driverOver(alwaysThrottled());

      await expect(
        firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'not-a-number' })),
      ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
      await expect(
        firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'not-a-number' }).pipe(toArray())),
      ).resolves.toEqual([expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR })]);
    });
  });
});
