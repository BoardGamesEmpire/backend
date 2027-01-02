import type { Admission, BudgetConfig, BudgetRequest, LayerConfig, UpstreamBudget, UpstreamSignal } from './types.js';
import { createUpstreamBudget } from './upstream-budget.js';

/** One layer on every route, four calls in any 1.1 seconds with one kept for live calls, unless told otherwise. */
const layer = (overrides: Partial<LayerConfig> = {}): LayerConfig => ({
  name: 'store',
  per: 'upstream',
  routes: '*',
  windows: [{ max: 4, periodMs: 1100, liveReserve: 1 }],
  ...overrides,
});

const budgetOf = (layers: LayerConfig[], config: Partial<BudgetConfig> = {}): UpstreamBudget =>
  createUpstreamBudget({ layers, maxLiveWaitMs: 5000, ...config });

const live = (overrides: Partial<BudgetRequest> = {}): BudgetRequest => ({
  route: 'search',
  trafficClass: 'live',
  ...overrides,
});

const background = (overrides: Partial<BudgetRequest> = {}): BudgetRequest => ({
  ...live(overrides),
  trafficClass: 'background',
});

/** Admits `count` calls, which all have room, and returns their admissions. */
const admitAll = async (budget: UpstreamBudget, count: number, request: BudgetRequest) => {
  const admissions: Extract<Admission, { admitted: true }>[] = [];

  for (let call = 0; call < count; call++) {
    const admission = await budget.admit(request);

    if (!admission.admitted) {
      throw new Error(`Call ${call + 1} of ${count} was refused by '${admission.layer}'`);
    }

    admissions.push(admission);
  }

  return admissions;
};

const admitted = { admitted: true, release: expect.any(Function) };

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('createUpstreamBudget (#1006)', () => {
  const window = { max: 4, periodMs: 1100, liveReserve: 1 };

  it.each<[string, Partial<BudgetConfig>]>([
    ['no layers', { layers: [] }],
    ['two layers of one name', { layers: [layer(), layer()] }],
    ['a layer with no windows', { layers: [layer({ windows: [] })] }],
    ['a window of 0 calls', { layers: [layer({ windows: [{ ...window, max: 0, liveReserve: 0 }] })] }],
    ['a window of half a call', { layers: [layer({ windows: [{ ...window, max: 1.5 }] })] }],
    ['a window of NaN calls', { layers: [layer({ windows: [{ ...window, max: NaN }] })] }],
    ['a window of endless calls', { layers: [layer({ windows: [{ ...window, max: Infinity }] })] }],
    ['a period of 0', { layers: [layer({ windows: [{ ...window, periodMs: 0 }] })] }],
    ['a period of NaN', { layers: [layer({ windows: [{ ...window, periodMs: NaN }] })] }],
    ['an endless period', { layers: [layer({ windows: [{ ...window, periodMs: Infinity }] })] }],
    ['a reserve below 0', { layers: [layer({ windows: [{ ...window, liveReserve: -1 }] })] }],
    ['a reserve of 0.5', { layers: [layer({ windows: [{ ...window, liveReserve: 0.5 }] })] }],
    ['a reserve of NaN', { layers: [layer({ windows: [{ ...window, liveReserve: NaN }] })] }],
    ['a reserve of the whole window', { layers: [layer({ windows: [{ ...window, liveReserve: 4 }] })] }],
    ['a margin below 0 on a window', { layers: [layer({ windows: [{ ...window, marginMs: -1 }] })] }],
    ['a margin of NaN on a window', { layers: [layer({ windows: [{ ...window, marginMs: NaN }] })] }],
    ['an endless margin on a window', { layers: [layer({ windows: [{ ...window, marginMs: Infinity }] })] }],
    ['a bad second window', { layers: [layer({ windows: [window, { ...window, max: 0 }] })] }],
    ['no calls in flight', { layers: [layer({ inFlight: { max: 0, liveReserve: 0 } })] }],
    ['NaN calls in flight', { layers: [layer({ inFlight: { max: NaN, liveReserve: 0 } })] }],
    ['a reserve of every slot', { layers: [layer({ inFlight: { max: 2, liveReserve: 2 } })] }],
    ['a longest wait below 0', { maxLiveWaitMs: -1 }],
    ['a longest wait of NaN', { maxLiveWaitMs: NaN }],
    ['an endless longest wait', { maxLiveWaitMs: Infinity }],
    ['a margin below 0', { deadlineMarginMs: -1 }],
    ['a margin of NaN', { deadlineMarginMs: NaN }],
    ['an endless margin', { deadlineMarginMs: Infinity }],
  ])('refuses %s', (_, config) => {
    expect(() => budgetOf([layer()], config)).toThrow(RangeError);
  });

  it('takes a longest wait of 0 and a margin of 0', () => {
    expect(() => budgetOf([layer()], { maxLiveWaitMs: 0, deadlineMarginMs: 0 })).not.toThrow();
  });
});

describe('admission (#1006)', () => {
  it('records nothing when one of two layers is full', async () => {
    const budget = budgetOf([
      layer({ name: 'a', windows: [{ max: 5, periodMs: 1000, liveReserve: 0 }] }),
      layer({ name: 'b', routes: ['both'], windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] }),
    ]);

    await expect(budget.admit(background({ route: 'both' }))).resolves.toEqual(admitted);
    await expect(budget.admit(background({ route: 'both' }))).resolves.toMatchObject({ admitted: false, layer: 'b' });

    // One of a's five is used: the refused call took none.
    await admitAll(budget, 4, background({ route: 'only-a' }));
    await expect(budget.admit(background({ route: 'only-a' }))).resolves.toMatchObject({ admitted: false, layer: 'a' });
  });

  it('refuses a background call at once with the exact wait', async () => {
    const budget = budgetOf([layer()]);
    await admitAll(budget, 3, background());
    jest.advanceTimersByTime(100);

    await expect(budget.admit(background())).resolves.toEqual({ admitted: false, layer: 'store', retryAfterMs: 1000 });
  });

  it('names the layer that is ready last', async () => {
    const budget = budgetOf([
      layer({ name: 'short', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] }),
      layer({ name: 'long', windows: [{ max: 1, periodMs: 60_000, liveReserve: 0 }] }),
      layer({ name: 'middle', windows: [{ max: 1, periodMs: 5000, liveReserve: 0 }] }),
    ]);
    await admitAll(budget, 1, background());

    await expect(budget.admit(background())).resolves.toEqual({ admitted: false, layer: 'long', retryAfterMs: 60_000 });
  });

  it("admits a call's whole cost or none of it", async () => {
    const budget = budgetOf([layer({ windows: [{ max: 10, periodMs: 1000, liveReserve: 2 }] })]);

    await expect(budget.admit(background({ cost: 5 }))).resolves.toEqual(admitted);
    await expect(budget.admit(background({ cost: 5 }))).resolves.toMatchObject({ admitted: false });
    await expect(budget.admit(background({ cost: 3 }))).resolves.toEqual(admitted);
  });

  it('a live call may cost the whole window, reserve and all', async () => {
    await expect(budgetOf([layer()]).admit(live({ cost: 4 }))).resolves.toEqual(admitted);
  });

  it("keeps one account's count apart from another's", async () => {
    const budget = budgetOf([layer({ per: 'account', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] })]);
    await admitAll(budget, 1, background({ account: 'a' }));

    await expect(budget.admit(background({ account: 'a' }))).resolves.toMatchObject({ admitted: false });
    await expect(budget.admit(background({ account: 'b' }))).resolves.toEqual(admitted);
  });

  // Only Date moves when a server's clock is set: a window counted by it would stay full for an hour.
  it("still frees the window after the server's clock is set back", async () => {
    const budget = budgetOf([layer()]);
    await admitAll(budget, 3, background());

    jest.setSystemTime(Date.now() - 3_600_000);
    jest.advanceTimersByTime(1100);

    await expect(budget.admit(background())).resolves.toEqual(admitted);
  });

  describe('calls in flight', () => {
    const twoAtOnce = () => budgetOf([layer({ inFlight: { max: 2, liveReserve: 1 } })]);

    it('answers the shortest window when only a slot is missing', async () => {
      const budget = twoAtOnce();
      await admitAll(budget, 1, background());

      await expect(budget.admit(background())).resolves.toEqual({
        admitted: false,
        layer: 'store',
        retryAfterMs: 1100,
      });
    });

    it('gives a slot back once however often release is called', async () => {
      const budget = twoAtOnce();
      const [first] = await admitAll(budget, 2, live());

      first.release();
      first.release();

      // One slot is free, and it is the one kept for live calls.
      await expect(budget.admit(background())).resolves.toMatchObject({ admitted: false });
      await expect(budget.admit(live())).resolves.toEqual(admitted);
    });

    it('gives a slot back on every layer the call drew on', async () => {
      const one = { max: 1, liveReserve: 0 };
      const budget = budgetOf([
        layer({ name: 'a', routes: ['both'], inFlight: one }),
        layer({ name: 'b', routes: ['both', 'only-b'], inFlight: one }),
      ]);
      const [open] = await admitAll(budget, 1, live({ route: 'both' }));
      await expect(budget.admit(background({ route: 'only-b' }))).resolves.toMatchObject({ admitted: false });

      open.release();

      await expect(budget.admit(background({ route: 'only-b' }))).resolves.toEqual(admitted);
      await expect(budget.admit(background({ route: 'both' }))).resolves.toMatchObject({ admitted: false, layer: 'b' });
    });

    it('one admission holds one slot, whatever its cost', async () => {
      const budget = twoAtOnce();

      await expect(budget.admit(live({ cost: 2 }))).resolves.toEqual(admitted);
      await expect(budget.admit(live({ cost: 2 }))).resolves.toEqual(admitted);
    });
  });

  describe("an adopter's mistakes", () => {
    const perAccount = () => budgetOf([layer({ per: 'account', routes: ['search'] })]);

    it.each([
      ['a route no layer names', { account: 'a', route: 'unheard-of' }],
      ['a layer that counts per account, with no account', {}],
      ['a layer that counts per account, with an empty account', { account: '' }],
    ])('admit and observe both refuse %s', async (_, overrides) => {
      const budget = perAccount();

      await expect(budget.admit(live(overrides))).rejects.toThrow(RangeError);
      expect(() => budget.observe(live(overrides), { kind: 'throttled' })).toThrow(RangeError);
    });

    it('observe refuses a layer it does not have', () => {
      expect(() => budgetOf([layer()]).observe(live(), { kind: 'throttled', layer: 'unheard-of' })).toThrow(RangeError);
    });

    it('observe refuses a layer the route does not draw on', () => {
      const budget = budgetOf([
        layer({ name: 'store', routes: ['search'] }),
        layer({ name: 'web-api', routes: ['owned-games'] }),
      ]);

      expect(() => budget.observe(live(), { kind: 'throttled', layer: 'web-api' })).toThrow(RangeError);
    });

    it('is reported even when the call was cancelled before it came', async () => {
      await expect(perAccount().admit(live({ signal: AbortSignal.abort() }))).rejects.toThrow(RangeError);
    });

    it.each([
      ['a cost of 0', live({ cost: 0 })],
      ['a cost of half a call', live({ cost: 0.5 })],
      ['a cost of NaN', live({ cost: NaN })],
      ['a live cost above the window', live({ cost: 5 })],
      ['a background cost that needs the reserve', background({ cost: 4 })],
      ['a deadline of NaN', live({ deadline: NaN })],
      ['a wait already spent of NaN', live({ waitedMs: NaN })],
      ['a wait already spent below 0', live({ waitedMs: -1 })],
    ])('admit refuses %s', async (_, request) => {
      await expect(budgetOf([layer()]).admit(request)).rejects.toThrow(RangeError);
    });
  });
});

describe('what the budget learns (#1006)', () => {
  /** `search` draws on both layers and `owned-games` on the second alone. */
  const twoLayers = () =>
    budgetOf([
      layer({ name: 'store', routes: ['search'] }),
      layer({ name: 'web-api', windows: [{ max: 10, periodMs: 5000, liveReserve: 0 }] }),
    ]);

  it('a 429 that names no layer blocks each layer the call drew on', async () => {
    const budget = twoLayers();

    budget.observe(background(), { kind: 'throttled', retryAfterMs: 2000 });

    await expect(budget.admit(background())).resolves.toEqual({
      admitted: false,
      layer: 'store',
      retryAfterMs: 2000,
    });
    await expect(budget.admit(background({ route: 'owned-games' }))).resolves.toEqual({
      admitted: false,
      layer: 'web-api',
      retryAfterMs: 2000,
    });
  });

  it('a 429 that names a layer leaves the others open', async () => {
    const budget = twoLayers();

    budget.observe(background(), { kind: 'throttled', layer: 'store', retryAfterMs: 2000 });

    await expect(budget.admit(background())).resolves.toMatchObject({ admitted: false, layer: 'store' });
    await expect(budget.admit(background({ route: 'owned-games' }))).resolves.toEqual(admitted);
  });

  // One account's number on a layer every account shares would hold them all back.
  it.each<[string, UpstreamSignal]>([
    ['limit', { kind: 'limit', max: 1, periodMs: 1100 }],
    ['remaining', { kind: 'remaining', remaining: 1 }],
  ])("a %s that names no layer reaches a route's only layer, and throws when it has several", async (_, signal) => {
    const only = budgetOf([layer()]);
    only.observe(background(), signal);
    await expect(only.admit(live())).resolves.toEqual(admitted);
    await expect(only.admit(background())).resolves.toMatchObject({ admitted: false });

    const several = twoLayers();
    expect(() => several.observe(background(), signal)).toThrow(RangeError);
    await admitAll(several, 3, background());
    await admitAll(several, 7, background({ route: 'owned-games' }));
  });

  it('a cost only a learned limit rules out is refused, not thrown', async () => {
    const budget = budgetOf([layer({ windows: [{ max: 10, periodMs: 1000, liveReserve: 2 }] })]);

    budget.observe(background(), { kind: 'limit', max: 3, periodMs: 1000 });

    await expect(budget.admit(background({ cost: 2 }))).resolves.toEqual({
      admitted: false,
      layer: 'store',
      retryAfterMs: 1000,
    });
  });

  it('a cost a learned limit rules out also waits out a 429', async () => {
    const budget = budgetOf([layer({ windows: [{ max: 10, periodMs: 1000, liveReserve: 2 }] })]);

    budget.observe(background(), { kind: 'limit', max: 3, periodMs: 1000 });
    budget.observe(background(), { kind: 'throttled', retryAfterMs: 60_000 });

    await expect(budget.admit(background({ cost: 2 }))).resolves.toMatchObject({
      admitted: false,
      retryAfterMs: 60_000,
    });
  });

  // The numbers are the upstream's, so a bad one can't be the DataGateway's
  // failure. Each is read as something harmless: it never throws, and it
  // neither opens the budget nor jams it.
  describe('a number that makes no sense', () => {
    /** What a budget answers to a background and a live call, ten times a second for three seconds. */
    const answersAfter = async (signal?: UpstreamSignal) => {
      const windows = [
        { max: 4, periodMs: 1100, liveReserve: 1 },
        { max: 12, periodMs: 60_000, liveReserve: 2 },
      ];
      const budget = budgetOf([layer({ windows })], { maxLiveWaitMs: 0 });
      await admitAll(budget, 1, live());
      jest.advanceTimersByTime(100);

      if (signal) {
        budget.observe(live(), signal);
      }

      const answers: (number | 'goes')[] = [];

      for (let tenth = 0; tenth < 30; tenth++) {
        for (const request of [background(), live()]) {
          const admission = await budget.admit(request);
          answers.push(admission.admitted ? 'goes' : admission.retryAfterMs);
        }

        jest.advanceTimersByTime(100);
      }

      return answers;
    };

    it.each<[string, string, UpstreamSignal, UpstreamSignal | undefined]>([
      ['a wait of NaN', 'none given', { kind: 'throttled', retryAfterMs: NaN }, { kind: 'throttled' }],
      ['a wait of -1', 'none given', { kind: 'throttled', retryAfterMs: -1 }, { kind: 'throttled' }],
      ['a wait of 0', 'none given', { kind: 'throttled', retryAfterMs: 0 }, { kind: 'throttled' }],
      ['an endless wait', 'none given', { kind: 'throttled', retryAfterMs: Infinity }, { kind: 'throttled' }],
      [
        'a reset after NaN',
        'none given',
        { kind: 'remaining', remaining: 0, resetAfterMs: NaN },
        { kind: 'remaining', remaining: 0 },
      ],
      [
        'a reset after -1',
        'none given',
        { kind: 'remaining', remaining: 0, resetAfterMs: -1 },
        { kind: 'remaining', remaining: 0 },
      ],
      [
        'a reset that never comes',
        'none given',
        { kind: 'remaining', remaining: 0, resetAfterMs: Infinity },
        { kind: 'remaining', remaining: 0 },
      ],
      ['-1 calls left', 'none left', { kind: 'remaining', remaining: -1 }, { kind: 'remaining', remaining: 0 }],
      ['2.9 calls left', '2', { kind: 'remaining', remaining: 2.9 }, { kind: 'remaining', remaining: 2 }],
      ['NaN calls left', 'no signal', { kind: 'remaining', remaining: NaN }, undefined],
      ['endless calls left', 'no signal', { kind: 'remaining', remaining: Infinity }, undefined],
      [
        'a limit of -1',
        '1, which still lets calls through',
        { kind: 'limit', max: -1, periodMs: 500 },
        { kind: 'limit', max: 1, periodMs: 500 },
      ],
      ['a limit of 2.9', '2', { kind: 'limit', max: 2.9, periodMs: 500 }, { kind: 'limit', max: 2, periodMs: 500 }],
      ['a limit of NaN', 'no signal', { kind: 'limit', max: NaN, periodMs: 500 }, undefined],
      ['an endless limit', 'no signal', { kind: 'limit', max: Infinity, periodMs: 500 }, undefined],
      ['a limit per NaN ms', 'no signal', { kind: 'limit', max: 1, periodMs: NaN }, undefined],
      ['a limit per -1 ms', 'no signal', { kind: 'limit', max: 1, periodMs: -1 }, undefined],
      ['a limit over an endless period', 'no signal', { kind: 'limit', max: 1, periodMs: Infinity }, undefined],
    ])('reads %s as %s', async (_, __, signal, meaning) => {
      expect(await answersAfter(signal)).toEqual(await answersAfter(meaning));
    });
  });

  it('forgets an account once its windows are empty', async () => {
    const budget = budgetOf([layer({ per: 'account', windows: [{ max: 2, periodMs: 1000, liveReserve: 0 }] })]);
    const a = background({ account: 'a' });
    const [first] = await admitAll(budget, 1, a);
    budget.observe(a, { kind: 'limit', max: 1, periodMs: 1000 });
    first.release();

    await expect(budget.admit(a)).resolves.toMatchObject({ admitted: false });

    jest.advanceTimersByTime(1000);
    await admitAll(budget, 1, background({ account: 'b' }));

    await admitAll(budget, 2, a);
  });
});

describe('a live call that has to wait (#1006)', () => {
  /** What became of a call so far: nothing while it waits. */
  interface Followed {
    answer?: Admission;
    error?: unknown;
  }

  /** Asks for a call without waiting for its answer, and keeps the answer once it comes. */
  const ask = (budget: UpstreamBudget, request: BudgetRequest): Followed => {
    const followed: Followed = {};

    budget.admit(request).then(
      (answer) => {
        followed.answer = answer;
      },
      (error: unknown) => {
        followed.error = error;
      },
    );

    return followed;
  };

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const answered = (calls: readonly Followed[]) => calls.filter(({ answer }) => answer?.admitted).length;

  /** A budget of `max` calls in any second, all of them used at once, with nothing kept for live calls. */
  const fullBudget = async (max = 1, config: Partial<BudgetConfig> = {}, overrides: Partial<LayerConfig> = {}) => {
    const budget = budgetOf([layer({ windows: [{ max, periodMs: 1000, liveReserve: 0 }], ...overrides })], config);
    await admitAll(budget, max, live());

    return budget;
  };

  it('waits for room, then goes', async () => {
    const call = ask(await fullBudget(), live());

    await pass(999);
    expect(call).toEqual({});

    await pass(1);
    expect(call.answer).toEqual(admitted);
  });

  describe('how long it waits', () => {
    it('is refused at once when room comes after its longest wait', async () => {
      const call = ask(await fullBudget(1, { maxLiveWaitMs: 999 }), live());

      await pass(0);

      expect(call.answer).toEqual({ admitted: false, layer: 'store', retryAfterMs: 1000 });
    });

    it('is refused at once when room comes after its deadline less the margin', async () => {
      const budget = await fullBudget(1, { deadlineMarginMs: 200 });
      const tooSoon = ask(budget, live({ deadline: Date.now() + 1199 }));
      const inTime = ask(budget, live({ deadline: Date.now() + 1200 }));

      await pass(0);
      expect(tooSoon.answer).toMatchObject({ admitted: false, retryAfterMs: 1000 });

      await pass(1000);
      expect(inTime.answer).toEqual(admitted);
    });

    it('a deadline never lengthens the longest wait', async () => {
      const call = ask(await fullBudget(1, { maxLiveWaitMs: 999 }), live({ deadline: Date.now() + 60_000 }));

      await pass(0);

      expect(call.answer).toMatchObject({ admitted: false });
    });

    it('what an earlier attempt waited comes off its longest wait', async () => {
      const budget = await fullBudget();
      const tooLong = ask(budget, live({ waitedMs: 4001 }));
      const inTime = ask(budget, live({ waitedMs: 4000 }));

      await pass(0);
      expect(tooLong.answer).toEqual({ admitted: false, layer: 'store', retryAfterMs: 1000 });

      await pass(1000);
      expect(inTime.answer).toEqual(admitted);
    });

    it('a call with no wait left still goes when there is room', async () => {
      await expect(budgetOf([layer()]).admit(live({ waitedMs: 60_000 }))).resolves.toEqual(admitted);
    });

    it('is refused when its longest wait ends with no slot free', async () => {
      const budget = budgetOf([layer({ inFlight: { max: 1, liveReserve: 0 } })], { maxLiveWaitMs: 2000 });
      await admitAll(budget, 1, live());
      const call = ask(budget, live());

      await pass(1999);
      expect(call).toEqual({});

      await pass(1);
      expect(call.answer).toEqual({ admitted: false, layer: 'store', retryAfterMs: 1100 });
    });

    it('a call past its deadline is refused even when there is room', async () => {
      const budget = budgetOf([layer()]);

      await expect(budget.admit(live({ deadline: Date.now() - 1 }))).resolves.toEqual({
        admitted: false,
        layer: 'store',
        retryAfterMs: 1,
      });
    });

    it('a deadline means nothing to a background call, which never waits', async () => {
      await expect(budgetOf([layer()]).admit(background({ deadline: Date.now() - 1 }))).resolves.toEqual(admitted);
    });

    it('a longest wait of 0 still admits a call that fits', async () => {
      await expect(budgetOf([layer()], { maxLiveWaitMs: 0 }).admit(live())).resolves.toEqual(admitted);
    });

    // A timer counts whole milliseconds and the clock doesn't, so one can wake
    // just before the room comes. The next wakes just after.
    it('a call whose room comes exactly at its longest wait goes', async () => {
      await pass(0.4);
      const call = ask(await fullBudget(1, { maxLiveWaitMs: 1000 }), live());

      await pass(999.8);
      expect(call).toEqual({});

      await pass(1);
      expect(call.answer).toEqual(admitted);
    });

    it('never asks for a timer longer than one can be, which would wake at once, over and over', async () => {
      const budget = budgetOf([layer({ inFlight: { max: 1, liveReserve: 0 } })], {
        maxLiveWaitMs: Number.MAX_SAFE_INTEGER,
      });
      await admitAll(budget, 1, live());
      const setTimer = jest.spyOn(globalThis, 'setTimeout');

      ask(budget, live());
      await pass(1000);

      expect(setTimer).toHaveBeenCalledTimes(1);
    });
  });

  describe('its place in line', () => {
    it('live calls go in the order they came, though a later one would fit first', async () => {
      const budget = budgetOf([layer({ windows: [{ max: 4, periodMs: 1000, liveReserve: 0 }] })]);
      await admitAll(budget, 3, live());
      const large = ask(budget, live({ cost: 3 }));
      await pass(500);
      const small = ask(budget, live());

      await pass(499);
      expect([large, small]).toEqual([{}, {}]);

      await pass(1);
      expect(answered([large, small])).toBe(2);
    });

    it('ten waiting calls wake to no more than the window allows', async () => {
      const budget = await fullBudget(4);
      const calls = Array.from({ length: 10 }, () => ask(budget, live()));
      const went: number[] = [];

      for (let second = 0; second < 3; second++) {
        const before = answered(calls);
        await pass(1000);
        went.push(answered(calls) - before);
      }

      expect(went).toEqual([4, 4, 2]);
    });

    it("one account's waiting call doesn't hold up another's", async () => {
      const budget = budgetOf([layer({ per: 'account', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] })]);
      await admitAll(budget, 1, live({ account: 'a' }));
      const a = ask(budget, live({ account: 'a' }));
      const b = ask(budget, live({ account: 'b' }));

      await pass(0);

      expect(a).toEqual({});
      expect(b.answer).toEqual(admitted);
    });

    // A waiting call holds the layer it waits on, not every layer it draws on:
    // one user at their own limit would stop everyone who shares the plan.
    it("one account's waiting call leaves the room in a layer every account shares", async () => {
      const budget = budgetOf([
        layer({ name: 'presence', per: 'account', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] }),
        layer({ name: 'plan', windows: [{ max: 10, periodMs: 60_000, liveReserve: 0 }] }),
      ]);
      await admitAll(budget, 1, live({ account: 'a' }));
      const a = ask(budget, live({ account: 'a' }));
      const b = ask(budget, live({ account: 'b' }));
      const c = ask(budget, background({ account: 'c' }));

      await pass(0);

      expect(a).toEqual({});
      expect(b.answer).toEqual(admitted);
      expect(c.answer).toEqual(admitted);
    });

    // The other account's call used room the waiting one needs as well, so its
    // wait can no longer end in time. It is told so now, not when it gives up.
    it('a waiting call that a later one pushes past its limit is refused at once', async () => {
      const budget = budgetOf([
        layer({ name: 'presence', per: 'account', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] }),
        layer({ name: 'plan', windows: [{ max: 2, periodMs: 10_000, liveReserve: 0 }] }),
      ]);
      await admitAll(budget, 1, live({ account: 'a' }));
      const a = ask(budget, live({ account: 'a' }));
      await pass(100);
      expect(a).toEqual({});

      const b = ask(budget, live({ account: 'b' }));
      await pass(0);

      expect(b.answer).toEqual(admitted);
      expect(a.answer).toEqual({ admitted: false, layer: 'plan', retryAfterMs: 9900 });
    });

    it('no background call passes a waiting live call', async () => {
      const budget = budgetOf([layer({ windows: [{ max: 4, periodMs: 1000, liveReserve: 0 }] })]);
      await admitAll(budget, 3, live());
      await pass(100);
      ask(budget, live({ cost: 3 }));

      // There is room for it now. What it is told to wait is a whole window,
      // since the live call takes the room that comes first.
      await expect(budget.admit(background())).resolves.toEqual({
        admitted: false,
        layer: 'store',
        retryAfterMs: 1000,
      });
    });

    // The timer wakes up to a millisecond after the room comes, which leaves a gap to slip into.
    it('a background call that comes with the room leaves it to the live call waiting for it', async () => {
      await pass(0.4);
      const budget = await fullBudget();
      const waiting = ask(budget, live());
      await pass(999.8);
      await pass(0.4);
      expect(waiting).toEqual({});

      await expect(budget.admit(background())).resolves.toMatchObject({ admitted: false, retryAfterMs: 1000 });
      expect(waiting.answer).toEqual(admitted);
    });

    it('a released slot goes to the waiting live call', async () => {
      const budget = budgetOf([layer({ inFlight: { max: 1, liveReserve: 0 } })]);
      const [open] = await admitAll(budget, 1, live());
      const waiting = ask(budget, live());
      await pass(0);
      expect(waiting).toEqual({});

      open.release();
      await pass(0);

      expect(waiting.answer).toEqual(admitted);
      await expect(budget.admit(background())).resolves.toMatchObject({ admitted: false });
    });
  });

  describe('when its caller cancels it', () => {
    it('leaves the queue and uses nothing', async () => {
      const budget = await fullBudget();
      const cancelling = new AbortController();
      const first = ask(budget, live({ signal: cancelling.signal }));
      const second = ask(budget, live());
      await pass(500);

      const reason = new Error('the user closed the search');
      cancelling.abort(reason);
      await pass(0);
      expect(first).toEqual({ error: reason });

      await pass(500);
      expect(second.answer).toEqual(admitted);

      // The window holds the second call alone, and has no room until it is a second old.
      await expect(budget.admit(background())).resolves.toMatchObject({ admitted: false, retryAfterMs: 1000 });
    });

    it('lets the call behind it go at once when that one fits', async () => {
      const budget = budgetOf([layer({ windows: [{ max: 4, periodMs: 1000, liveReserve: 0 }] })]);
      await admitAll(budget, 3, live());
      const cancelling = new AbortController();
      ask(budget, live({ cost: 3, signal: cancelling.signal }));
      const small = ask(budget, live());
      await pass(0);
      expect(small).toEqual({});

      cancelling.abort();
      await pass(0);

      expect(small.answer).toEqual(admitted);
    });

    it('a signal already aborted rejects without using budget', async () => {
      const budget = budgetOf([layer({ windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] })]);
      const reason = new Error('closed before it was asked');

      await expect(budget.admit(live({ signal: AbortSignal.abort(reason) }))).rejects.toBe(reason);
      await expect(budget.admit(live())).resolves.toEqual(admitted);
    });
  });

  it('a 429 refuses at once the waiting calls it pushes past their limit, and keeps the rest', async () => {
    const budget = await fullBudget();
    const hurried = ask(budget, live({ deadline: Date.now() + 2000 }));
    const patient = ask(budget, live());
    await pass(100);

    budget.observe(live(), { kind: 'throttled', retryAfterMs: 3000 });
    await pass(0);
    expect(hurried.answer).toEqual({ admitted: false, layer: 'store', retryAfterMs: 3000 });
    expect(patient).toEqual({});

    await pass(2999);
    expect(patient).toEqual({});
    await pass(1);
    expect(patient.answer).toEqual(admitted);
  });

  it('a limit that rules out the cost of a waiting call refuses it at once', async () => {
    const budget = await fullBudget(4);
    const call = ask(budget, live({ cost: 3 }));
    await pass(100);

    budget.observe(live(), { kind: 'limit', max: 2, periodMs: 1000 });
    await pass(0);

    expect(call.answer).toEqual({ admitted: false, layer: 'store', retryAfterMs: 1000 });
  });

  it('an account a call waits for is not forgotten', async () => {
    const budget = budgetOf([
      layer({ name: 'presence', per: 'account', windows: [{ max: 1, periodMs: 1000, liveReserve: 0 }] }),
      layer({ name: 'plan', routes: ['search'], windows: [{ max: 1, periodMs: 3000, liveReserve: 0 }] }),
    ]);
    await admitAll(budget, 1, live({ account: 'b' }));
    const waiting = ask(budget, live({ account: 'a' }));

    // Nothing of a's is counted yet, so this call would forget it.
    await budget.admit(background({ account: 'b', route: 'presence' }));
    await pass(3000);
    expect(waiting.answer).toEqual(admitted);

    await expect(budget.admit(background({ account: 'a', route: 'presence' }))).resolves.toMatchObject({
      admitted: false,
      layer: 'presence',
    });
  });

  describe('leaves no timer and no abort listener behind', () => {
    const waitingCall = async (config: Partial<BudgetConfig> = {}) => {
      const cancelling = new AbortController();
      const stopListening = jest.spyOn(cancelling.signal, 'removeEventListener');
      const budget = await fullBudget(1, config);
      const call = ask(budget, live({ signal: cancelling.signal }));
      await pass(0);
      expect(jest.getTimerCount()).toBe(1);

      return { budget, call, cancelling, stopListening };
    };

    const expectNothingLeft = (stopListening: jest.SpyInstance) => {
      expect(jest.getTimerCount()).toBe(0);
      expect(stopListening).toHaveBeenCalledWith('abort', expect.any(Function));
    };

    it('once it is admitted', async () => {
      const { call, stopListening } = await waitingCall();

      await pass(1000);

      expect(call.answer).toEqual(admitted);
      expectNothingLeft(stopListening);
    });

    it('once it is refused', async () => {
      const { budget, call, stopListening } = await waitingCall();

      budget.observe(live(), { kind: 'throttled', retryAfterMs: 60_000 });
      await pass(0);

      expect(call.answer).toMatchObject({ admitted: false });
      expectNothingLeft(stopListening);
    });

    it('once it is cancelled', async () => {
      const { call, cancelling, stopListening } = await waitingCall();

      cancelling.abort();
      await pass(0);

      expect(call.error).toBe(cancelling.signal.reason);
      expectNothingLeft(stopListening);
    });
  });
});
