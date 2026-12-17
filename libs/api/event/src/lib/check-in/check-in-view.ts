import type { EventCheckIn, Prisma } from '@bge/database';
import type { ScopeComposer } from '@bge/permissions';
import type { AttendeeSummary } from '../attendee/attendee-summary';
import { readableAttendees } from '../attendee/attendee-summary';

/**
 * A check-in as the routes serve it (#1748): the row, and the attendee it
 * names. The attendee is null for a caller who may not read them, and a
 * removed attendee is still named, since who came stays true (#1213).
 */
export type CheckInView = EventCheckIn & { attendee: AttendeeSummary | null };

/**
 * Adds each check-in's attendee, read once for them all under the attendee
 * read ceiling, never through the check-in's own select: there, a key holding
 * only read on check-ins would see the names and avatars it can't read on the
 * attendee routes (#404, #559).
 *
 * `db` may be a write's transaction, so the read runs before its commit.
 */
export async function withAttendees(
  db: Prisma.TransactionClient,
  scopeComposer: ScopeComposer,
  checkIns: readonly EventCheckIn[],
): Promise<CheckInView[]> {
  const attendees = await readableAttendees(
    db,
    scopeComposer,
    checkIns.map((checkIn) => checkIn.attendeeId),
  );

  return checkIns.map((checkIn) => ({ ...checkIn, attendee: attendees.get(checkIn.attendeeId) ?? null }));
}
