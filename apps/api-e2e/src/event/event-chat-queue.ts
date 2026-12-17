import type { Response, Test } from 'supertest';
import type { Barrier } from '../support/lock-barrier';
import {
  backendsQueuedBehind,
  expectBackendsQueuedBehind,
  expectLockWaiter,
  withBarrier,
} from '../support/lock-barrier';

/**
 * Two requests meeting at a row, for the event chat's e2e specs (#1545, #1552):
 * a barrier holds the row one of them needs, and the test goes on once the
 * database says both are waiting. A pair of requests merely sent together
 * would pass whichever order they ran in.
 */

/** Generous for the reason `event-delete-race.spec.ts` gives: a cold request clears several guards first. */
export const REQUEST_REACHES_LOCK_MS = 20_000;

/** A request that is expected to wait, sent now and kept hold of safely, as `event-delete-race.spec.ts` sends one. */
export const fire = (send: () => Test) => {
  let outcome: string | undefined;
  const settled = send().then(
    (response) => {
      outcome = `HTTP ${response.status}`;

      return response;
    },
    (error: unknown) => {
      outcome = `it failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    },
  );

  settled.catch(() => undefined);

  return { settled, settledEarly: () => outcome };
};

/** The barrier's own backends, which are never a request under test. */
export const barrierPids = (barrier: Barrier): number[] => [barrier.waiter.pid, barrier.observer.pid];

/**
 * Holds the row `lock` names, sends `first` and waits until it is queued on
 * it, then sends `second` and waits until both are queued: the second behind
 * the holder, or behind the first. The holder lets go once `meanwhile` is
 * done, if given. Answers both, in the order sent, and the statements they
 * waited on, the first's first.
 */
export const queued = async (options: {
  readonly first: () => Test;
  readonly lock: { readonly params: readonly unknown[]; readonly sql: string };
  readonly meanwhile?: () => Promise<void>;
  readonly second: () => Test;
}): Promise<{ answers: readonly [Response, Response]; waitedOn: readonly [string, string] }> =>
  withBarrier(async (barrier) => {
    const { holder } = barrier;

    await holder.begin();
    await expect(holder.query(options.lock.sql, options.lock.params)).resolves.toHaveLength(1);

    const first = fire(options.first);
    const firstWaiter = await expectLockWaiter(barrier, {
      heldBy: holder.pid,
      description: 'the first request',
      timeoutMs: REQUEST_REACHES_LOCK_MS,
      exclude: barrierPids(barrier),
      settledEarly: first.settledEarly,
    });

    const second = fire(options.second);
    await Promise.race([
      expectBackendsQueuedBehind(barrier, {
        heldBy: holder.pid,
        count: 2,
        description: 'the first request, and the second behind it',
        timeoutMs: REQUEST_REACHES_LOCK_MS,
      }),
      // One that takes no lock answers at once, and is told apart from one that is slow.
      second.settled.then(({ status }): never => {
        throw new Error(`The second request answered HTTP ${status} without waiting for the first`);
      }),
    ]);

    // A waiter's statement, as first seen, can be older than its wait
    // (#1594). Both are waiting by now, so one more look names what each
    // waits on, the two together.
    const waiters = await backendsQueuedBehind(barrier.observer, holder.pid, barrierPids(barrier));
    const statementOf = (isFirst: boolean) =>
      waiters.find(({ pid }) => (pid === firstWaiter.pid) === isFirst)?.query ?? 'no statement: it no longer waits';

    await options.meanwhile?.();

    // Let go before anything else is asked: both requests are inside
    // interactive transactions, and one that outlives its budget answers 500.
    await holder.rollback();

    return {
      answers: [await first.settled, await second.settled],
      waitedOn: [statementOf(true), statementOf(false)],
    };
  });
