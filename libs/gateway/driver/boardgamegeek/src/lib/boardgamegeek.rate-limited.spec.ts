import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import type { FakeFetchReply } from '@boardgamesempire/gateway-driver-contract-testing';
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

const RATE_LIMIT_RETRY_MS = 1;

/** A driver over a BGG that answers every request with `reply`. */
const driverOver = (reply: FakeFetchReply) =>
  new BoardGameGeekDriver({
    fetch: createFakeFetch(() => reply),
    apiKey: 'test-key',
    version: '0.0.0-test',
    logger: silent,
    timing: { rateLimitRetryMs: RATE_LIMIT_RETRY_MS },
  });

/** BGG asking for two minutes, longer than the caller waits, so the call fails at once. */
const THROTTLED_FOR_TWO_MINUTES: FakeFetchReply = {
  status: 429,
  statusText: 'Too Many Requests',
  headers: { 'retry-after': '120' },
};

/** BGG naming no wait, so the caller retries once and is throttled again. */
const THROTTLED: FakeFetchReply = { status: 429, statusText: 'Too Many Requests' };

// ADR 0003: a 429 the caller couldn't get past answers RATE_LIMITED with the
// wait, so the worker waits rather than reading an ERROR as "not found" (#1777).
describe('BoardGameGeekDriver when BGG keeps throttling (#1777)', () => {
  const rpcs: [string, (driver: BoardGameGeekDriver) => Promise<{ status: proto.ResultStatus }[]>][] = [
    [
      'searchGames',
      (driver) => firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Catan' }).pipe(toArray())),
    ],
    ['fetchGame', async (driver) => [await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '13' }))]],
    [
      'fetchExpansions',
      (driver) => firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '13' }).pipe(toArray())),
    ],
  ];

  it.each(rpcs)('%s answers RATE_LIMITED with the wait BGG asked for', async (_rpc, ask) => {
    const answers = await ask(driverOver(THROTTLED_FOR_TWO_MINUTES));

    expect(answers).toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 120_000 },
    ]);
  });

  it.each(rpcs)('%s answers RATE_LIMITED with the wait it used when the retry is throttled too', async (_rpc, ask) => {
    const answers = await ask(driverOver(THROTTLED));

    expect(answers).toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: RATE_LIMIT_RETRY_MS },
    ]);
  });
});
