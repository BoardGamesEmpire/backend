import type { Prisma } from '@bge/database';
import { OccurrenceStatus } from '@bge/database';

/**
 * The statuses of a date still in play: proposed or confirmed. A declined or
 * cancelled date is not in play (#796). `lineupStillAhead` reads the same list,
 * so the switch to Fixed and a lineup's supplier rules agree on which dates
 * are in play.
 */
export const DATES_IN_PLAY_STATUSES = [OccurrenceStatus.Proposed, OccurrenceStatus.Confirmed] as const;

/**
 * How many of an event's dates are in play. Call it under the event's row lock
 * (`lockLiveEvent`, `writeEventDates`), or a date written beside it goes
 * unseen. A Fixed event's one date is the same "dates in play" rule: adding a
 * date counts with this (#966).
 */
export function countDatesInPlay(tx: Prisma.TransactionClient, eventId: string): Promise<number> {
  return tx.eventOccurrence.count({
    where: { eventId, status: { in: [...DATES_IN_PLAY_STATUSES] } },
  });
}
