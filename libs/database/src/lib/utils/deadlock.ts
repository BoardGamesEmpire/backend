import { PG, PrismaError } from '@status/codes';
import { sqlStateOfError } from './driver-error';
import { isRecord } from './is-record';

/** SQLSTATE `deadlock_detected`. Postgres chose a victim and aborted it. */
export const DEADLOCK_SQLSTATE: string = PG.DeadlockDetected;

/**
 * Whether an error is Postgres aborting this transaction as a deadlock victim.
 *
 * Measured against a real database (#398, `apps/api-e2e/src/database/deadlock-shape.spec.ts`),
 * because a deadlock arrives in more than one shape and the difference is the whole
 * reason it once rendered as an untyped 500. On `@prisma/adapter-pg@7.10`:
 *
 * - the losing statement was a model write → `PrismaClientKnownRequestError`
 *   P2034 ("write conflict or a deadlock"), driver error under
 *   `meta.driverAdapterError`;
 * - the losing statement was raw → `PrismaClientKnownRequestError` P2010, driver
 *   error under `meta.driverAdapterError`.
 *
 * Up to 7.8 the model-write case was a bare `DriverAdapterError` with no Prisma
 * class around it and no Prisma `code` at all — the #398 shape.
 *
 * So this accepts P2034, which means by definition the thing a client's retry
 * answers, and otherwise reads the SQLSTATE rather than the Prisma code, from the
 * bare position as well as under `meta`, so a regression to the old shape still
 * classifies.
 *
 * Deliberately NOT a type predicate: the two shapes share no class, so narrowing to
 * one of them would be a lie about the other.
 */
export function isDeadlockError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }

  if (error['code'] === PrismaError.TransactionWriteConflict) {
    return true;
  }

  return sqlStateOfError(error) === DEADLOCK_SQLSTATE;
}
