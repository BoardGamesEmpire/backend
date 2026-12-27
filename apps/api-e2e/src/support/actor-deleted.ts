import type request from 'supertest';
import { barrierPids, fire, REQUEST_REACHES_LOCK_MS } from '../event/event-chat-queue';
import { expectLockWaiter, withBarrier } from './lock-barrier';

/**
 * Sends a write that has to wait, and deletes the account making it before it
 * goes on (#1824).
 *
 * `lock` is something the write takes once it has been authenticated and let
 * in. The barrier holds it until the write is seen waiting, deletes the user
 * in the same transaction, and commits: the write then goes on with its user
 * gone. The delete is a statement rather than the route, which would add locks
 * of its own to what the write meets.
 */
export async function answerOnceActorIsDeleted(options: {
  readonly lock: { readonly params: readonly unknown[]; readonly sql: string };
  readonly send: () => request.Test;
  readonly userId: string;
}): Promise<request.Response> {
  return withBarrier(async (barrier) => {
    const { holder } = barrier;

    await holder.begin();
    await holder.query(options.lock.sql, options.lock.params);

    const write = fire(options.send);
    await expectLockWaiter(barrier, {
      heldBy: holder.pid,
      description: 'the write whose account is about to be deleted',
      timeoutMs: REQUEST_REACHES_LOCK_MS,
      exclude: barrierPids(barrier),
      settledEarly: write.settledEarly,
    });

    await expect(holder.query('DELETE FROM users WHERE id = $1 RETURNING id', [options.userId])).resolves.toHaveLength(
      1,
    );
    await holder.commit();

    return write.settled;
  });
}
