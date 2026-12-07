import { Prisma } from '../client';

/**
 * Takes the user's row `FOR KEY SHARE` for the rest of the caller's
 * transaction: the lock a foreign key to the user takes, taken first rather
 * than at the first insert that references the user (#228).
 *
 * Users are hard-deleted, and the delete locks the user row before it
 * cascades to the rows that reference it. A transaction that locks one of
 * those rows and then inserts another that references the user takes the two
 * in the opposite order. A user's plugin settings write does exactly that: it
 * updates the user's unit enablement, then inserts a user plugin secret. Run
 * beside that user's account deletion, each would hold a row the other waits
 * on, and Postgres would abort one of them. Taken first, this lock makes the
 * deletion wait for the transaction, or the transaction wait for the deletion
 * and then find the user's rows gone.
 *
 * `FOR KEY SHARE` because it is the weakest mode that conflicts with the
 * delete: concurrent writers for the same user, and updates to the user's
 * non-key columns, don't wait on it.
 *
 * A user already deleted leaves no row to lock. The caller's next read finds
 * the rows that referenced it gone too and answers as it would for any absent
 * row.
 *
 * NOTE: raw SQL because Prisma exposes no row-locking clause. That it blocks
 * the deletion, and nothing else, is pinned against a real database by
 * `apps/api-e2e/src/plugin/user-key-share-lock.spec.ts`.
 */
export async function lockUserKeyShare(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT u.id
    FROM users u
    WHERE u.id = ${userId}
    FOR KEY SHARE
  `);
}
