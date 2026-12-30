import type { Prisma, PrismaClient } from '@bge/database';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { ProductCall } from '../support/pausing-before';
import { pausingBefore } from '../support/pausing-before';

/**
 * The races the `@bge/product` specs arrange (#1571, #1576): two writes that
 * meet at a lock, each in a transaction of its own, watched through a barrier
 * so that they really interleave.
 */

type Write<T> = (tx: Prisma.TransactionClient) => Promise<T>;

/**
 * Runs `first` in a transaction and holds it open, starts `second` in
 * another, and lets `first` commit only once `second` is waiting on a lock it
 * holds. `second`'s outcome is what is returned. A `second` that finishes
 * without waiting fails here: it decided on the state `first` had not yet
 * committed, which is the race the row lock exists to close.
 */
export async function behind<T>(prisma: PrismaClient, first: Write<unknown>, second: Write<T>): Promise<T> {
  return withBarrier(async (barrier) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    let holding!: (pid: number) => void;
    const held = new Promise<number>((resolve) => {
      holding = resolve;
    });

    const holder = prisma.$transaction(
      async (tx) => {
        await first(tx);
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        holding(pid);
        await released;
      },
      { timeout: 20_000 },
    );
    // A failure in `first` rejects before `held` ever resolves.
    const heldBy = await Promise.race([held, holder.then(() => Promise.reject(new Error('never held')))]);

    let settled: string | undefined;
    const waiter = prisma.$transaction(second, { timeout: 20_000 });
    waiter.then(
      () => (settled = 'it succeeded'),
      (error: unknown) => (settled = `it failed: ${String(error)}`),
    );

    try {
      await expectLockWaiter(barrier, { description: 'the second write', heldBy, settledEarly: () => settled });
    } finally {
      release();
      await holder;
    }

    return waiter;
  });
}

/** Where {@link whilePaused} holds the first write back: before the `nth` call of `tx.product[method]`. */
interface PausePoint {
  method: ProductCall;
  nth?: number;
}

/**
 * Runs `first` in a transaction paused at `at`, so it holds what it has locked
 * by then, starts `second`, and lets `first` go on once `second` is waiting on
 * a lock it holds. Both outcomes are returned, `first`'s first. A `second` that
 * finishes without waiting fails here, since nothing then interleaved.
 */
export async function whilePaused(
  prisma: PrismaClient,
  { method, nth = 1 }: PausePoint,
  first: Write<unknown>,
  second: { description: string; run: () => Promise<unknown> },
): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
  return withBarrier(async (barrier) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    let pausedBy!: (pid: number) => void;
    const paused = new Promise<number>((resolve) => {
      pausedBy = resolve;
    });

    const writing = prisma.$transaction(
      async (tx) => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;

        return first(
          pausingBefore(tx, method, nth, async () => {
            pausedBy(pid);
            await released;
          }),
        );
      },
      { timeout: 20_000 },
    );
    // A write that fails or finishes before the pause rejects the race.
    const heldBy = await Promise.race([paused, writing.then(() => Promise.reject(new Error('never paused')))]);

    let settled: string | undefined;
    const other = second.run().then(
      (value) => {
        settled = 'it succeeded';

        return value;
      },
      (error: unknown) => {
        settled = `it failed: ${String(error)}`;
        throw error;
      },
    );
    const outcomes = Promise.allSettled([writing, other]);

    try {
      await expectLockWaiter(barrier, { description: second.description, heldBy, settledEarly: () => settled });
    } finally {
      release();
    }

    return outcomes;
  });
}

/**
 * Deletes the account of `userId` while `write` is paused at `at`, and lets the
 * write go on once the deletion is waiting on it. Both must succeed: a write
 * that had not locked the user first would leave each waiting on the other, and
 * Postgres would abort one.
 */
export async function deletingAccountDuring(
  prisma: PrismaClient,
  userId: string,
  at: PausePoint,
  write: Write<unknown>,
): Promise<void> {
  const outcomes = await whilePaused(prisma, at, write, {
    description: 'the account deletion',
    run: () => prisma.user.delete({ where: { id: userId } }),
  });

  const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [String(outcome.reason)] : []));
  expect(failures).toEqual([]);
}
