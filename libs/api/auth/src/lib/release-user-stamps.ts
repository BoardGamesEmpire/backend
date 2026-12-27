import type { PrismaClient } from '@bge/database';
import { Prisma } from '@bge/database';

/**
 * The columns that say who cancelled, deleted, opened, ended or reopened an
 * event or a date: every foreign key from the two tables to `users` that is
 * set to NULL when the user is deleted. An e2e test compares this list with
 * `pg_constraint`, so a stamp added later fails it until it is listed here.
 */
export const USER_STAMPS = {
  events: ['cancelled_by_id', 'deleted_by_id'],
  event_occurrences: ['cancelled_by_id', 'opened_by_id', 'ended_by_id', 'reopened_by_id'],
} as const;

/**
 * How long each transaction of a user's removal may take, the time it waits
 * for a lock included. Prisma's default is five seconds, less than an event
 * write may hold a row the removal needs, and a removal that ran out would run
 * out again on every retry (#1655).
 */
export const USER_REMOVAL_TRANSACTION_TIMEOUT_MS = 5 * 60 * 1000;

const columnsOf = (columns: readonly string[]) => Prisma.join(columns.map((column) => Prisma.raw(column)));

const cleared = (columns: readonly string[], userId: string) =>
  Prisma.join(columns.map((column) => Prisma.sql`${Prisma.raw(column)} = NULLIF(${Prisma.raw(column)}, ${userId})`));

/**
 * Clears the user from the events and dates they stamped, as deleting their
 * account would, in a transaction of its own that commits before that deletion
 * starts (#1655).
 *
 * The deletion locks the user's row, then their attendee rows, then these. An
 * event write holds the event before it takes an attendee's row or a date's,
 * so the two could each wait on the other. With the stamps gone first, the
 * deletion matches no event or date and never waits for one. This takes the
 * events first, in id order, then writes only those and their dates, and holds
 * nothing of the user's, so it crosses no write that does.
 *
 * It must not share the deletion's transaction: it would then hold the events
 * while waiting for the user's row, which a chat write takes the other way
 * round. A stamp the user makes once the events are being locked is left to the
 * deletion, which can still lose a deadlock over it, and then deletes nothing. A deletion that
 * fails or is refused after this leaves the stamps cleared.
 *
 * NOTE: raw SQL because Prisma exposes no row-locking clause, and because its
 * updates would move `updated_at`, which the foreign keys leave alone.
 */
export async function releaseUserStamps(prisma: Pick<PrismaClient, '$transaction'>, userId: string): Promise<void> {
  const { events, event_occurrences: dates } = USER_STAMPS;

  const release = async (tx: Prisma.TransactionClient) => {
    const held = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT e.id
      FROM events e
      WHERE ${userId} IN (${columnsOf(events)})
        OR EXISTS (
          SELECT 1 FROM event_occurrences o
          WHERE o.event_id = e.id AND ${userId} IN (${columnsOf(dates.map((column) => `o.${column}`))})
        )
      ORDER BY e.id
      FOR NO KEY UPDATE
    `);

    if (held.length === 0) {
      return;
    }

    const heldIds = Prisma.join(held.map(({ id }) => id));
    await tx.$executeRaw(Prisma.sql`
      UPDATE events SET ${cleared(events, userId)}
      WHERE ${userId} IN (${columnsOf(events)}) AND id IN (${heldIds})
    `);
    await tx.$executeRaw(Prisma.sql`
      UPDATE event_occurrences SET ${cleared(dates, userId)}
      WHERE ${userId} IN (${columnsOf(dates)}) AND event_id IN (${heldIds})
    `);
  };

  await prisma.$transaction(release, { timeout: USER_REMOVAL_TRANSACTION_TIMEOUT_MS });
}
