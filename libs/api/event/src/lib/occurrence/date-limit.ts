import type { Prisma } from '@bge/database';
import { EVENT_DATE_LIMIT } from './constants';
import { eventDateLimitReached } from './occurrence-refusals';

/**
 * Refuses another date for an event that holds the limit, or more: an event
 * whose dates were made before the limit keeps them (#1935). Call it under the
 * event's row lock (`writeEventDates`), or a date written beside it goes unseen.
 */
export async function assertDateRoom(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
  const dates = await tx.eventOccurrence.count({ where: { eventId } });

  if (dates >= EVENT_DATE_LIMIT) {
    throw eventDateLimitReached();
  }
}
