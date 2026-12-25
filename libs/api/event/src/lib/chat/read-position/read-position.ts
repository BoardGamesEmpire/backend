import type { Prisma } from '@bge/database';

/**
 * The number of the last chat message ever sent in an event chat, deleted ones
 * included, or 0 for one with none (#1550). It takes no lock.
 */
export async function latestChatSequence(
  db: Pick<Prisma.TransactionClient, 'eventChatCounter'>,
  eventId: string,
): Promise<number> {
  const counter = await db.eventChatCounter.findUnique({ where: { eventId }, select: { lastSequence: true } });

  return counter?.lastSequence ?? 0;
}

/**
 * Raises an attendee's read position to `sequence`, and never lowers it
 * (#1550). Give it no number past {@link latestChatSequence}: a send sets its
 * author's read position and relies on none being ahead of it (#1545). 0 is
 * what no chat state reads as, so it writes nothing.
 *
 * Each statement is atomic, so this needs no transaction. The insert does
 * nothing where the attendee has a chat state already, having waited for one
 * another transaction is inserting. The update's guard is in the `where` with
 * no `limit`, so it is checked again after a wait for another write, and of
 * two numbers the higher stands, whichever arrives last.
 */
export async function raiseReadPosition(
  db: Pick<Prisma.TransactionClient, 'eventChatState'>,
  attendeeId: string,
  sequence: number,
): Promise<void> {
  if (sequence <= 0) {
    return;
  }

  const { count } = await db.eventChatState.createMany({
    data: [{ attendeeId, lastReadSequence: sequence }],
    skipDuplicates: true,
  });

  if (count === 0) {
    await db.eventChatState.updateMany({
      where: { attendeeId, lastReadSequence: { lt: sequence } },
      data: { lastReadSequence: sequence },
    });
  }
}
