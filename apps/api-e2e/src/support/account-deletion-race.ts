import type { Actors } from '@bge/testing-e2e';
import type request from 'supertest';
import { postToAuth, signInAgain } from './auth-routes';
import type { BarrierConnection } from './lock-barrier';
import { expectBackendsQueuedBehind, expectLockWaiter, withBarrier } from './lock-barrier';

const REMOVE_USER_PATH = '/api/auth/admin/remove-user';

/** Generous for the reason `household-write-tombstone.spec.ts` gives: a cold request clears several guards first. */
const REQUEST_REACHES_LOCK_MS = 20_000;

/** Under the 5s budget of the write's own transaction, which a longer wait would outlive. */
const WRITE_REACHES_LOCK_MS = 4_000;

/** `POST /api/auth/admin/remove-user` as the Owner, signed in again so the session carries the admin role. */
export async function accountRemover(baseUrl: string, actors: Actors): Promise<(userId: string) => request.Test> {
  const headers = await signInAgain(baseUrl, await actors.owner());

  return (userId) => postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId });
}

/** Sends the request now, and keeps hold of it safely while it is stuck. */
export const fire = (send: () => request.Test) => {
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

/**
 * Runs `write` against the deletion of an account, the two meeting at a lock
 * the barrier holds (#1655).
 *
 * The order decides whether the race proves anything. `hold` takes a row the
 * deletion reaches only after it has locked the user's, so the deletion stops
 * part way. Only once it is seen waiting there is the write sent, and only
 * once that is queued too does the barrier let go. Sent the other way round,
 * the write finishes first and nothing could have deadlocked.
 */
export async function raceAccountDeletion(options: {
  readonly hold: (holder: BarrierConnection) => Promise<unknown>;
  readonly remove: () => request.Test;
  readonly write: () => request.Test;
}): Promise<{ readonly removal: request.Response; readonly written: request.Response }> {
  return withBarrier(async (barrier) => {
    const { holder } = barrier;

    await holder.begin();
    await options.hold(holder);

    const removal = fire(options.remove);
    await expectLockWaiter(barrier, {
      heldBy: holder.pid,
      description: "the account's deletion",
      timeoutMs: REQUEST_REACHES_LOCK_MS,
      exclude: [barrier.waiter.pid, barrier.observer.pid],
      settledEarly: removal.settledEarly,
    });

    const written = fire(options.write);
    await expectBackendsQueuedBehind(barrier, {
      heldBy: holder.pid,
      count: 2,
      description: "the account's deletion and the write beside it",
      timeoutMs: WRITE_REACHES_LOCK_MS,
    });

    await holder.commit();

    const [removalAnswer, writeAnswer] = await Promise.all([removal.settled, written.settled]);

    return { removal: removalAnswer, written: writeAnswer };
  });
}
