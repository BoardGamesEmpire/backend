import type { BudgetRequest, UpstreamBudget } from './types.js';
import { createUpstreamBudget } from './upstream-budget.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How many of `count` calls, asked for one after another, go out. */
const sent = async (budget: UpstreamBudget, count: number, request: BudgetRequest): Promise<number> => {
  let calls = 0;

  for (let call = 0; call < count; call++) {
    const admission = await budget.admit(request);

    if (admission.admitted) {
      admission.release();
      calls += 1;
    }
  }

  return calls;
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// Three upstreams that limit in three different ways. The numbers are the
// scenarios' own, not limits to copy.

describe('Steam: its store limits each network address, and its Web API each key (#1006)', () => {
  const steam = () =>
    createUpstreamBudget({
      layers: [
        {
          name: 'store',
          per: 'upstream',
          routes: ['search', 'appdetails'],
          windows: [{ max: 200, periodMs: 5 * MINUTE_MS, liveReserve: 40 }],
        },
        {
          name: 'web-api',
          per: 'upstream',
          routes: ['owned-games'],
          windows: [{ max: 100_000, periodMs: DAY_MS, liveReserve: 0 }],
        },
      ],
      maxLiveWaitMs: 5000,
    });

  it('a sync of 650 games stops after 160 calls, and a search still goes out', async () => {
    const budget = steam();

    await expect(sent(budget, 650, { route: 'appdetails', trafficClass: 'background' })).resolves.toBe(160);
    await expect(sent(budget, 1, { route: 'search', trafficClass: 'live' })).resolves.toBe(1);
  });

  it('a 429 from the store leaves the Web API open', async () => {
    const budget = steam();

    budget.observe({ route: 'search', trafficClass: 'live' }, { kind: 'throttled', retryAfterMs: MINUTE_MS });

    await expect(sent(budget, 1, { route: 'appdetails', trafficClass: 'background' })).resolves.toBe(0);
    await expect(sent(budget, 1, { route: 'owned-games', trafficClass: 'background' })).resolves.toBe(1);
  });
});

describe('Xbox: each service limits each user, and a plan limits everyone together (#1006)', () => {
  /** A burst and a sustain window, for each user. */
  const service = (name: string) => ({
    name,
    per: 'account' as const,
    routes: [name],
    windows: [
      { max: 10, periodMs: 15_000, liveReserve: 0 },
      { max: 30, periodMs: 5 * MINUTE_MS, liveReserve: 0 },
    ],
  });

  const xbox = () =>
    createUpstreamBudget({
      layers: [
        service('presence'),
        service('title-history'),
        {
          name: 'plan',
          per: 'upstream',
          routes: '*',
          windows: [{ max: 40, periodMs: 60 * MINUTE_MS, liveReserve: 0 }],
        },
      ],
      maxLiveWaitMs: 5000,
    });

  const presence = (account: string): BudgetRequest => ({ account, route: 'presence', trafficClass: 'background' });
  const titles = (account: string): BudgetRequest => ({ account, route: 'title-history', trafficClass: 'background' });

  it("one user at a service's limit stops neither another user nor the other service", async () => {
    const budget = xbox();

    await expect(sent(budget, 11, presence('a'))).resolves.toBe(10);

    await expect(sent(budget, 1, presence('b'))).resolves.toBe(1);
    await expect(sent(budget, 1, titles('a'))).resolves.toBe(1);
  });

  it('the sustain window stops a user whose bursts all fit', async () => {
    const budget = xbox();
    const bursts: number[] = [];

    for (let burst = 0; burst < 4; burst++) {
      bursts.push(await sent(budget, 10, presence('a')));
      jest.advanceTimersByTime(15_000);
    }

    expect(bursts).toEqual([10, 10, 10, 0]);
  });

  it("a lower limit in one user's 429 narrows that user's service alone", async () => {
    const budget = xbox();

    // The call that drew the 429 counts toward the limit it named.
    await expect(sent(budget, 1, presence('a'))).resolves.toBe(1);
    budget.observe(presence('a'), { kind: 'limit', layer: 'presence', max: 5, periodMs: 15_000 });

    await expect(sent(budget, 11, presence('a'))).resolves.toBe(4);
    await expect(sent(budget, 11, titles('a'))).resolves.toBe(10);
    await expect(sent(budget, 11, presence('b'))).resolves.toBe(10);

    // The plan still allows its own 40, of which 25 are used.
    await expect(sent(budget, 11, titles('b'))).resolves.toBe(10);
    await expect(sent(budget, 11, presence('c'))).resolves.toBe(5);
  });

  it('a full plan stops every user, whatever room they have of their own', async () => {
    const budget = xbox();

    for (const user of ['c', 'd']) {
      await sent(budget, 10, presence(user));
      await sent(budget, 10, titles(user));
    }

    for (const user of ['a', 'b']) {
      await expect(budget.admit(presence(user))).resolves.toEqual({
        admitted: false,
        layer: 'plan',
        retryAfterMs: 60 * MINUTE_MS,
      });
    }
  });
});

describe('PlayStation Network: one limit, and a ban for going over it (#1006)', () => {
  it('a 429 that names no wait stops every call for the whole window', async () => {
    const budget = createUpstreamBudget({
      layers: [
        {
          name: 'psn',
          per: 'upstream',
          routes: '*',
          windows: [{ max: 240, periodMs: 15 * MINUTE_MS, liveReserve: 40 }],
        },
      ],
      maxLiveWaitMs: 5000,
    });
    const trophies: BudgetRequest = { route: 'trophies', trafficClass: 'background' };
    const search: BudgetRequest = { route: 'search', trafficClass: 'live' };
    await sent(budget, 1, trophies);

    budget.observe(trophies, { kind: 'throttled' });

    for (const request of [trophies, search]) {
      await expect(budget.admit(request)).resolves.toEqual({
        admitted: false,
        layer: 'psn',
        retryAfterMs: 15 * MINUTE_MS,
      });
    }

    jest.advanceTimersByTime(15 * MINUTE_MS);
    await expect(sent(budget, 1, search)).resolves.toBe(1);
  });
});
