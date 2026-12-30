import { isDeadlockError } from './deadlock';
import { isPrismaUniqueConstraintError } from './prisma-errors';

/**
 * Runs `write` once more when it fails with a unique violation or a deadlock,
 * either of which aborts its transaction in Postgres (#1576). A unique
 * violation is what a concurrent writer of the same new thing leaves, and the
 * second run finds it.
 *
 * `write` must own its transaction: inside a caller's, the failure has already
 * aborted it, and the second run fails too.
 */
export async function retryOnConflict<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isPrismaUniqueConstraintError(error) && !isDeadlockError(error)) {
      throw error;
    }

    return write();
  }
}
