import type { Event } from '@bge/database';
import { Prisma } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { BadRequestException } from '@nestjs/common';
import { Http } from '@status/codes';

/**
 * Refuses a write that would add or confirm a date on a cancelled event
 * (#795). A cancelled event's dates are all cancelled or declined, and a new
 * Confirmed one would sit under an event called off.
 *
 * It reads the event's cancel `FOR SHARE`, which conflicts with the
 * `FOR NO KEY UPDATE` a cancel holds on the same row, so the two take turns.
 * A date write that comes second sees the cancel and answers 400. One that
 * comes first commits its date before the cancel reads the dates, and the
 * cancel's update of Confirmed dates catches it. Run it in the write's own
 * transaction, before the write.
 *
 * A missing event is left to the write that calls this, which answers it
 * with its own 404.
 */
export async function assertEventNotCancelled(tx: Prisma.TransactionClient, eventId: string): Promise<void> {
  const [event] = await tx.$queryRaw<{ cancelledAt: Date | null }[]>(
    Prisma.sql`SELECT cancelled_at AS "cancelledAt" FROM events WHERE id = ${eventId} FOR SHARE`,
  );

  if (event && event.cancelledAt !== null) {
    throw new BadRequestException(t('errors.event.cancelled'));
  }
}

/**
 * Refuses a write that plans the event, such as an RSVP, an invite, a
 * nomination or a change to its dates, once the event is cancelled or
 * archived (#956): 400 `EVENT_ARCHIVED`, else `EVENT_CANCELLED`. An event that
 * is both answers for the archive, since it has to be unarchived before it can
 * be reopened.
 *
 * Run it in the write's own transaction, under the lock the write holds on the
 * event's row. A cancel and an archive take that row `FOR NO KEY UPDATE`, which
 * conflicts with every lock a write beneath the event takes, so a write that
 * queued behind one reads it here. A write may run it before its transaction
 * too, to answer early, but only the check under the lock holds against a race.
 *
 * Run it after the write's permission check, so a caller without the grant
 * gets their 403 and learns nothing of the event's state. A write whose grant
 * is in its update's `where` runs it straight after the update: the refusal
 * rolls the update back.
 *
 * It is each write's own call rather than part of the locks, because some
 * writes that take the same locks still go through: taking back what someone
 * brought to the event, and removing an attendee.
 *
 * A missing event is left to the write that calls this, which answers it with
 * its own 404.
 */
export async function assertEventTakesPlanning(
  tx: Pick<Prisma.TransactionClient, 'event'>,
  eventId: string,
): Promise<void> {
  const event = await tx.event.findUnique({
    where: { id: eventId },
    select: { archivedAt: true, cancelledAt: true },
  });

  if (!event) {
    return;
  }

  assertNotArchived(event);

  if (event.cancelledAt !== null) {
    throw new CodedHttpException(Http.BadRequest, 'EVENT_CANCELLED', t('errors.event.cancelled'));
  }
}

/**
 * Refuses a write to an archived event with 400 `EVENT_ARCHIVED`, from a row
 * the caller read under its lock (#956). An archived event is put away, so it
 * takes no changes, a host's upkeep included, until it is unarchived. A write
 * that a cancelled event refuses too calls {@link assertEventTakesPlanning}.
 */
export function assertNotArchived(event: Pick<Event, 'archivedAt'>): void {
  if (event.archivedAt !== null) {
    throw new CodedHttpException(Http.BadRequest, 'EVENT_ARCHIVED', t('errors.event.archived'));
  }
}

/**
 * Refuses a write that would make a date of an archived event live, or check
 * someone in to one, with `EVENT_ARCHIVED` (#1747, #1748). An archived event
 * is put away: its status reads Archived and it leaves every list, so a date
 * of it that went live would run where nobody sees it. Archiving refuses
 * while a date is live, and this is the other way round.
 *
 * It reads the event under the caller's lock on its row, which an archive's
 * `FOR NO KEY UPDATE` conflicts with, so the two take turns. A missing event
 * is left to the caller, which has answered its 404 already.
 */
export async function assertEventNotArchived(
  tx: Pick<Prisma.TransactionClient, 'event'>,
  eventId: string,
): Promise<void> {
  const event = await tx.event.findUnique({ where: { id: eventId }, select: { archivedAt: true } });

  if (event) {
    assertNotArchived(event);
  }
}
