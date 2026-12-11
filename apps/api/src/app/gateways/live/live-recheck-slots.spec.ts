import { LiveRecheckSlots } from './live-recheck-slots';

const DEADLINE_MS = 1_000;

/** A call that settles only when the spec says. */
const pending = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, reject, resolve };
};

/** Lets every callback already due run: promise reactions and the timers that are due now. */
const settle = () => jest.advanceTimersByTimeAsync(0);

/**
 * The slots the live re-checks share on an api process (#1534): how many
 * calls run at once, and what a call that misses its deadline does to the
 * caller and to the slot it holds.
 */
describe('LiveRecheckSlots (#1534)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('runs no more calls at once than it has slots, and starts the next as one settles (#1534)', async () => {
    const slots = new LiveRecheckSlots(2, DEADLINE_MS);
    const calls = [pending<string>(), pending<string>(), pending<string>()];
    const started: number[] = [];

    const answers = calls.map((call, index) =>
      slots.run(() => {
        started.push(index);

        return call.promise;
      }),
    );
    await settle();

    expect(started).toEqual([0, 1]);

    calls[1].resolve('second');
    await settle();

    expect(started).toEqual([0, 1, 2]);

    calls[0].resolve('first');
    calls[2].resolve('third');

    await expect(Promise.all(answers)).resolves.toEqual(['first', 'second', 'third']);
  });

  it("rejects a call that hasn't settled by its deadline, counted from when it started (#1534)", async () => {
    const slots = new LiveRecheckSlots(1, DEADLINE_MS);
    const first = pending<string>();
    const second = pending<string>();
    const firstAnswer = slots.run(() => first.promise);
    const secondAnswer = slots.run(() => second.promise);
    const secondOutcome = secondAnswer.catch((error: unknown) => error);

    // The second call waits for the slot without its deadline running.
    await jest.advanceTimersByTimeAsync(DEADLINE_MS / 2);
    first.resolve('first');
    await expect(firstAnswer).resolves.toBe('first');

    await jest.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    second.resolve('second');

    await expect(secondOutcome).resolves.toBe('second');
  });

  it('rejects the caller at the deadline, but keeps the slot until the call really settles (#1534)', async () => {
    const slots = new LiveRecheckSlots(1, DEADLINE_MS);
    const stalled = pending<string>();
    const started: string[] = [];
    const stalledAnswer = slots.run(() => {
      started.push('stalled');

      return stalled.promise;
    });
    const stalledOutcome = stalledAnswer.catch((error: unknown) => error);

    await jest.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(await stalledOutcome).toEqual(new Error(`Live re-check did not answer within ${DEADLINE_MS}ms`));

    // A stalled call still holds a database connection, so the next waits for its slot.
    const next = slots.run(async () => {
      started.push('next');

      return 'next';
    });
    await settle();

    expect(started).toEqual(['stalled']);

    stalled.resolve('late');

    await expect(next).resolves.toBe('next');
    expect(started).toEqual(['stalled', 'next']);
  });

  it.each<[string, () => Promise<string>]>([
    ['rejects', () => Promise.reject(new Error('refused'))],
    [
      'throws before it returns a promise',
      () => {
        throw new Error('refused');
      },
    ],
  ])('gives back the slot of a call that %s, and rejects with its error (#1534)', async (_how, call) => {
    const slots = new LiveRecheckSlots(1, DEADLINE_MS);

    await expect(slots.run(call)).rejects.toThrow('refused');
    await expect(slots.run(async () => 'next')).resolves.toBe('next');
  });
});
