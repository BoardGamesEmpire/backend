import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import type { FakeFetch, FakeFetchReply } from '@boardgamesempire/gateway-driver-contract-testing';
import { createFakeFetch, neverReply } from '@boardgamesempire/gateway-driver-contract-testing';
import type { Admission, BudgetRequest, UpstreamBudget } from '@boardgamesempire/gateway-pacing';
import * as proto from '@boardgamesempire/proto-gateway';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Observable, Subscription } from 'rxjs';
import { IgdbDriver } from './igdb.driver';

const tokenNamed = (name: string) => JSON.stringify({ access_token: name, expires_in: 3600, token_type: 'bearer' });
const TOKEN = tokenNamed('token');
const { TRAFFIC_CLASS_BACKGROUND, TRAFFIC_CLASS_LIVE } = proto.TrafficClass;
const { RESULT_STATUS_NOT_FOUND, RESULT_STATUS_RATE_LIMITED, RESULT_STATUS_SOURCE_DONE } = proto.ResultStatus;

const silent: DriverLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const nothing: FakeFetchReply = { body: '[]' };
const status = (code: number): FakeFetchReply => ({ status: code });

const isQuery = ({ url }: { url: URL }) => url.host === 'api.igdb.com';
const queries = (fetch: FakeFetch) => fetch.requests.filter(isQuery).length;

/** A fetch that hands out tokens, answers IGDB's queries with `replies` in turn, and any after those with no rows. */
const igdbAnswering = (...replies: FakeFetchReply[]): FakeFetch => {
  let asked = 0;

  return createFakeFetch((request) => (isQuery(request) ? (replies[asked++] ?? nothing) : { body: TOKEN }));
};

/** A fetch that hands out tokens, and never answers a query. */
const hung = (): FakeFetch => createFakeFetch((request) => (isQuery(request) ? neverReply() : { body: TOKEN }));

const started = async (fetch: FakeFetch, budget?: UpstreamBudget): Promise<IgdbDriver> => {
  const driver = new IgdbDriver({
    budget,
    fetch,
    credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
    version: '0.0.0-test',
    logger: silent,
  });
  await driver.start();

  return driver;
};

const searchFor = (driver: IgdbDriver) => driver.searchGames({ correlationId: 'c', query: 'Hades' });

/** A fetch as an import's job makes it. */
const importOf = (driver: IgdbDriver) =>
  driver.fetchGame({ correlationId: 'c', externalId: '1', trafficClass: TRAFFIC_CLASS_BACKGROUND });

interface Followed<T> {
  answers: T[];
  done: boolean;
  subscription: Subscription;
}

/** Starts a call and keeps what it answers, without waiting for it. */
const follow = <T>(answer$: Observable<T>): Followed<T> => {
  const answers: T[] = [];
  const subscription = answer$.subscribe((answer) => answers.push(answer));

  return {
    answers,
    get done() {
      return subscription.closed;
    },
    subscription,
  };
};

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// IGDB allows 4 requests a second and 8 open at once, and the driver stays
// inside both rather than finding out by a 429 (#1006).
describe("IgdbDriver keeps inside IGDB's limits (#1006)", () => {
  it('sends no more than 4 queries in any 1.1 seconds', async () => {
    const fetch = igdbAnswering();
    const driver = await started(fetch);

    const searches = Array.from({ length: 6 }, () => follow(searchFor(driver)));

    await pass(1099);
    expect(queries(fetch)).toBe(4);

    await pass(1);
    expect(queries(fetch)).toBe(6);
    expect(searches.every(({ done }) => done)).toBe(true);
  });

  it('an import leaves room for a search', async () => {
    const fetch = igdbAnswering();
    const driver = await started(fetch);
    const imports = Array.from({ length: 3 }, () => follow(importOf(driver)));
    await pass(100);
    expect(imports.map(({ answers }) => answers[0].status)).toEqual(Array(3).fill(RESULT_STATUS_NOT_FOUND));

    const fourth = follow(importOf(driver));
    await pass(0);
    expect(fourth.answers).toEqual([{ correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1000 }]);
    expect(queries(fetch)).toBe(3);

    follow(searchFor(driver));
    await pass(0);
    expect(queries(fetch)).toBe(4);
  });

  it('opens 8 queries at most, 2 of them kept for live calls, and a search waits 5 seconds', async () => {
    const fetch = hung();
    const driver = await started(fetch);

    for (let second = 0; second < 2; second++) {
      Array.from({ length: 3 }, () => follow(importOf(driver)));
      await pass(1100);
    }

    const seventh = follow(importOf(driver));
    await pass(0);
    expect(seventh.answers).toEqual([{ correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1100 }]);
    expect(queries(fetch)).toBe(6);

    follow(searchFor(driver));
    follow(searchFor(driver));
    const ninth = follow(searchFor(driver));
    await pass(4999);
    expect(queries(fetch)).toBe(8);
    expect(ninth.answers).toEqual([]);

    await pass(1);
    expect(queries(fetch)).toBe(8);
    expect(ninth.answers).toEqual([
      { correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1100 },
      { correlationId: 'c', status: RESULT_STATUS_SOURCE_DONE },
    ]);
  });

  describe('after a 429', () => {
    it('a live call is asked again a second later', async () => {
      const fetch = igdbAnswering(status(429));
      const driver = await started(fetch);

      const search = follow(searchFor(driver));

      await pass(999);
      expect(queries(fetch)).toBe(1);

      await pass(1);
      expect(queries(fetch)).toBe(2);
      expect(search.answers).toEqual([{ correlationId: 'c', status: RESULT_STATUS_SOURCE_DONE }]);
    });

    it('a background call is answered at once, without a second query', async () => {
      const fetch = igdbAnswering(status(429));
      const driver = await started(fetch);

      const fetched = follow(importOf(driver));
      await pass(0);

      expect(fetched.answers).toEqual([{ correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1000 }]);
      await pass(5000);
      expect(queries(fetch)).toBe(1);
    });

    // The first 429's second has passed by the time a retry answers 429 too,
    // so without that one counting, the calls waiting behind it would go out.
    it.each([
      ['the retry of a 429', [status(429), status(429)], 1000],
      ['the retry of a 401', [status(401), status(429)], 0],
    ])('a 429 to %s holds other calls back too', async (_, replies, answeredAt) => {
      const fetch = igdbAnswering(...replies);
      const driver = await started(fetch);
      const first = follow(searchFor(driver));
      await pass(answeredAt);
      expect(first.answers[0]).toEqual({ correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1000 });
      expect(queries(fetch)).toBe(2);

      follow(searchFor(driver));
      await pass(999);
      expect(queries(fetch)).toBe(2);

      await pass(1);
      expect(queries(fetch)).toBe(3);
    });
  });

  // The API gives a search 15 seconds, so a retry can't wait another 5.
  describe('a live call waits 5 seconds in all, its retry included', () => {
    /** Starts a search that 16 others are ahead of, so it is sent after 4.4 seconds. */
    const searchBehind16 = (driver: IgdbDriver) => {
      Array.from({ length: 16 }, () => follow(searchFor(driver)));

      return follow(searchFor(driver));
    };

    it('after a 429, it is answered throttled rather than wait past that', async () => {
      const fetch = igdbAnswering(...Array(16).fill(nothing), status(429));
      const search = searchBehind16(await started(fetch));

      await pass(4399);
      expect(search.answers).toEqual([]);

      await pass(1);
      expect(search.answers).toEqual([
        { correlationId: 'c', status: RESULT_STATUS_RATE_LIMITED, retryAfterMs: 1000 },
        { correlationId: 'c', status: RESULT_STATUS_SOURCE_DONE },
      ]);

      await pass(5000);
      expect(queries(fetch)).toBe(17);
    });

    // Only waiting for room counts. Twitch may be slow while IGDB has room.
    it('after a 401, time spent on the new token is not waiting', async () => {
      let asked = 0;
      let tokens = 0;
      const fetch = createFakeFetch(async (request) => {
        if (isQuery(request)) {
          return ++asked === 17 ? status(401) : nothing;
        }

        if (++tokens > 1) {
          await new Promise((resolve) => setTimeout(resolve, 6000));
        }

        return { body: TOKEN };
      });
      const driver = await started(fetch);
      const search = searchBehind16(driver);

      // Four others take the room just before the token comes, at 10.4 seconds.
      await pass(9800);
      Array.from({ length: 4 }, () => follow(searchFor(driver)));
      await pass(1099);
      expect(queries(fetch)).toBe(21);
      expect(search.answers).toEqual([]);

      await pass(1);
      expect(queries(fetch)).toBe(22);
      expect(search.answers).toEqual([{ correlationId: 'c', status: RESULT_STATUS_SOURCE_DONE }]);
    });
  });

  it('a search cancelled while it waits is never sent, and uses no room', async () => {
    const fetch = igdbAnswering();
    const driver = await started(fetch);
    Array.from({ length: 4 }, () => follow(searchFor(driver)));
    const waiting = follow(searchFor(driver));
    await pass(500);

    waiting.subscription.unsubscribe();
    await pass(600);
    expect(queries(fetch)).toBe(4);

    Array.from({ length: 4 }, () => follow(searchFor(driver)));
    await pass(0);
    expect(queries(fetch)).toBe(8);
  });

  // Another call's 401 can replace the token while a query waits, and the old
  // one would only draw a 401 of its own.
  it('a query that waited carries the token of the moment it is sent', async () => {
    let issued = 0;
    let asked = 0;
    const fetch = createFakeFetch((request) => {
      if (!isQuery(request)) {
        return { body: tokenNamed(`token ${++issued}`) };
      }

      return ++asked === 1 ? status(401) : nothing;
    });
    const driver = await started(fetch);

    Array.from({ length: 5 }, () => follow(searchFor(driver)));
    await pass(1100);

    const [old, renewed] = ['Bearer token 1', 'Bearer token 2'];
    expect(fetch.requests.filter(isQuery).map(({ headers }) => headers['authorization'])).toEqual([
      ...Array(4).fill(old),
      ...Array(2).fill(renewed),
    ]);
  });

  // A plugin's fetch belongs to the call whose async context it runs in, and
  // refuses once that call has ended. Sent from the budget's own timer, a
  // query that waited would run as whichever call set the timer.
  it('a query that waited is sent as its own call', async () => {
    const caller = new AsyncLocalStorage<string>();
    const sentAs: (string | undefined)[] = [];
    const fetch = createFakeFetch((request) => {
      if (!isQuery(request)) {
        return { body: TOKEN };
      }

      sentAs.push(caller.getStore());

      return nothing;
    });
    const driver = await started(fetch);

    for (const name of ['1', '2', '3', '4', '5', '6']) {
      caller.run(name, () => follow(searchFor(driver)));
    }

    await pass(1100);

    expect(sentAs).toEqual(['1', '2', '3', '4', '5', '6']);
  });
});

describe('what IgdbDriver asks its budget (#1006)', () => {
  /** A budget that admits every call, and keeps what it was asked. `admitting` runs just before it answers. */
  const openBudget = (admitting: () => void = () => undefined) => {
    const release = jest.fn();
    const admit = jest.fn<Promise<Admission>, [BudgetRequest]>(async () => {
      await Promise.resolve();
      admitting();

      return { admitted: true, release };
    });

    return { admit, observe: jest.fn(), release } satisfies UpstreamBudget & { release: jest.Mock };
  };

  const classesAsked = ({ admit }: ReturnType<typeof openBudget>) =>
    admit.mock.calls.map(([{ trafficClass }]) => trafficClass);

  it.each<[string, (driver: IgdbDriver, trafficClass?: proto.TrafficClass) => Observable<unknown>, number]>([
    ['searchGames', (driver, trafficClass) => driver.searchGames({ correlationId: 'c', query: 'x', trafficClass }), 1],
    ['fetchGame', (driver, trafficClass) => driver.fetchGame({ correlationId: 'c', externalId: '1', trafficClass }), 1],
    [
      'fetchGames',
      (driver, trafficClass) => driver.fetchGames({ correlationId: 'c', externalIds: ['1', '2'], trafficClass }),
      1,
    ],
    [
      'fetchExpansions',
      (driver, trafficClass) => driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1', trafficClass }),
      1,
    ],
    [
      'fetchFamilyGames, for its page and its count',
      (driver, trafficClass) =>
        driver.fetchFamilyGames({
          correlationId: 'c',
          familyExternalId: 'franchise:7',
          limit: 20,
          offset: 0,
          trafficClass,
        }),
      2,
    ],
  ])('%s goes as the traffic class its request carries, and live without one', async (_, ask, each) => {
    const budget = openBudget();
    const driver = await started(igdbAnswering(), budget);

    for (const trafficClass of [TRAFFIC_CLASS_BACKGROUND, TRAFFIC_CLASS_LIVE, undefined]) {
      follow(ask(driver, trafficClass));
      await pass(0);
    }

    expect(classesAsked(budget)).toEqual(
      ['background', 'live', 'live'].flatMap((trafficClass) => Array(each).fill(trafficClass)),
    );
  });

  // A list must be complete, so it waits for room rather than fail part-way.
  it.each<[string, (driver: IgdbDriver) => Observable<unknown>]>([
    ['listPlatforms', (driver) => driver.listPlatforms({ correlationId: 'c' })],
    ['listCategories', (driver) => driver.listCategories({ correlationId: 'c' })],
  ])('%s, whose request carries no traffic class, goes as live', async (_, ask) => {
    const budget = openBudget();

    follow(ask(await started(igdbAnswering(), budget)));
    await pass(0);

    expect(classesAsked(budget)).toEqual(['live']);
  });

  it('a token request draws on no budget, and a query sent again after a 401 does', async () => {
    const budget = openBudget();
    const fetch = igdbAnswering(status(401));
    const driver = await started(fetch, budget);
    expect(budget.admit).not.toHaveBeenCalled();

    follow(searchFor(driver));
    await pass(0);

    expect(fetch.requests.filter((request) => !isQuery(request))).toHaveLength(2);
    expect(budget.admit).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => FakeFetch, boolean]>([
    ['answered', () => igdbAnswering(), false],
    ['failed', () => igdbAnswering(status(500)), false],
    ['unsubscribed from', hung, true],
  ])('gives its slot back once when a query is %s', async (_, fetching, unsubscribes) => {
    const budget = openBudget();
    const fetch = fetching();
    const search = follow(searchFor(await started(fetch, budget)));
    await pass(0);
    expect(queries(fetch)).toBe(1);

    if (unsubscribes) {
      expect(budget.release).not.toHaveBeenCalled();
      search.subscription.unsubscribe();
      await pass(0);
    }

    expect(budget.release).toHaveBeenCalledTimes(1);

    // Only a 429 says anything about IGDB's limits.
    expect(budget.observe).not.toHaveBeenCalled();
  });

  it('a query is never sent when its call ends as it is admitted', async () => {
    const fetch = igdbAnswering();
    const budget = openBudget(() => search.subscription.unsubscribe());
    const driver = await started(fetch, budget);

    const search = follow(searchFor(driver));
    await pass(0);

    expect(budget.admit).toHaveBeenCalledTimes(1);
    expect(queries(fetch)).toBe(0);
    expect(budget.release).toHaveBeenCalledTimes(1);
  });

  it('tells the budget of a 429 before it gives the slot back, so no waiting call goes out through it', async () => {
    const budget = openBudget();
    const driver = await started(igdbAnswering(status(429)), budget);

    follow(searchFor(driver));
    await pass(0);

    expect(budget.observe).toHaveBeenCalledWith(expect.objectContaining({ trafficClass: 'live' }), {
      kind: 'throttled',
      retryAfterMs: 1000,
    });
    expect(budget.observe.mock.invocationCallOrder[0]).toBeLessThan(budget.release.mock.invocationCallOrder[0]);
  });
});
