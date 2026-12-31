import { DATABASE_CONNECT_TIMEOUT_MS } from '@bge/database';

/**
 * The limits of every transaction an import job takes (#1576, #2069). The jobs
 * have one attempt, so passing either one fails the import.
 *
 * - `maxWait` is the wait for a connection. It is as long as the pool gives any
 *   other statement, where Prisma's default of 2 s would fail an import that
 *   finishes while the pool is busy.
 * - `timeout` counts the wait for a lock, and another import of the same
 *   product, one with many versions, can hold its lock for longer than Prisma's
 *   default of 5 s.
 */
export const IMPORT_TRANSACTION_OPTIONS = { maxWait: DATABASE_CONNECT_TIMEOUT_MS, timeout: 60_000 } as const;
