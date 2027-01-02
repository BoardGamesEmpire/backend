import { disposeHookWarning, settleWithin } from './within-bound';

describe('settleWithin', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('answers settled when the work settles within the bound, and leaves no timer behind (#1686)', async () => {
    jest.useFakeTimers();

    await expect(settleWithin(async () => 'done', 1_000)).resolves.toEqual({ ended: 'settled' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('answers threw, with what was thrown, for work that throws at once or rejects (#1686)', async () => {
    const failure = new Error('close failed');

    await expect(
      settleWithin(() => {
        throw failure;
      }, 1_000),
    ).resolves.toEqual({ ended: 'threw', thrown: failure });
    await expect(settleWithin(() => Promise.reject(failure), 1_000)).resolves.toEqual({
      ended: 'threw',
      thrown: failure,
    });
  });

  it('answers timed-out once the bound passes for work that never settles, and not before (#1686, #1355)', async () => {
    jest.useFakeTimers();
    let waited: unknown;

    const done = settleWithin(() => new Promise<never>(() => undefined), 10_000).then((wait) => {
      waited = wait;
    });

    await jest.advanceTimersByTimeAsync(9_999);
    expect(waited).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1);
    await done;

    expect(waited).toEqual({ ended: 'timed-out' });
    expect(jest.getTimerCount()).toBe(0);
  });

  // A wait for a plugin is no reason to keep a process from exiting, unless
  // the bound itself is what lets the process finish.
  it('keeps the process alive for its bound only when asked to (#1686)', async () => {
    jest.useFakeTimers();
    const timers = jest.spyOn(globalThis, 'setTimeout');

    void settleWithin(() => new Promise<never>(() => undefined), 1_000);
    void settleWithin(() => new Promise<never>(() => undefined), 1_000, { keepsProcessAlive: true });

    expect(timers.mock.results.map((set) => (set.value as NodeJS.Timeout).hasRef())).toEqual([false, true]);
  });
});

describe('disposeHookWarning', () => {
  const describeThrown = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown));

  it('has nothing to say for a hook that settled (#1686)', () => {
    expect(disposeHookWarning("Plugin 'acme.demo-sink'", { ended: 'settled' }, 10_000, describeThrown)).toBeNull();
  });

  it('names whose hook ran out of time, and the bound (#1686)', () => {
    expect(disposeHookWarning("Plugin 'acme.demo-sink'", { ended: 'timed-out' }, 10_000, describeThrown)).toBe(
      "Plugin 'acme.demo-sink' did not finish its dispose hook within 10000 ms; it is no longer waited for",
    );
  });

  it('names whose hook threw, and what it threw (#1686)', () => {
    expect(
      disposeHookWarning(
        "Plugin 'acme.demo-sink'",
        { ended: 'threw', thrown: new Error('close failed') },
        10_000,
        describeThrown,
      ),
    ).toBe("Plugin 'acme.demo-sink' threw from its dispose hook: close failed");
  });
});
