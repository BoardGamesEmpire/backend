import type { Actor } from '@bge/actor-context';
import { sessionUserId } from '@bge/actor-context';
import { Prisma } from '@bge/database';
import type { ChatReader } from './chat-refusals';
import { chatReadRefusal, requireChatReader } from './chat-refusals';

/**
 * Holds the event and the caller's attendee row as they are, and the caller's
 * account from being deleted, until the caller's transaction ends, then answers
 * the actor's access read under those locks, throwing the coded refusal of a
 * chat they can't read (`requireChatReader`, #1545). Run it first in the write's
 * own transaction, and judge the write from the access it returns.
 *
 * It takes the caller's user row `FOR KEY SHARE`, then the event's row
 * `FOR SHARE`, then the caller's attendee row `FOR SHARE`. The first waits on
 * the deletion of the caller's account, and comes before the event's row
 * because that deletion clears the account from the attendee rows, and from
 * the event rows it cancelled or deleted, while holding the user row that a
 * message's foreign key needs. The second waits on a cancel, an archive, a
 * policy edit and the event's delete, and the third on the caller's RSVP and
 * on a host removing them, since each updates its row: whichever comes second
 * sees the first. A removal deletes the attendee's event role while it holds
 * their row, so which role it is holds too. The lock order, and why it can't
 * deadlock with the event's other writes, is stated once on `shareLiveEvent`.
 *
 * It doesn't hold the host mute's row, the event role's grants or the
 * household's delete, so a host mute's write must take the target's attendee
 * row `FOR NO KEY UPDATE` to take turns with a chat write (#1552).
 *
 * It isn't `shareLiveEvent`, whose 404 carries no code. The event need not be
 * live, nor the attendee still on it: the facts read under the locks decides,
 * and answers `EVENT_CHAT_NOT_FOUND` for a deleted event and a removed attendee
 * alike. With no attendee row to lock, a deleted account's included, it answers
 * the same without reading the facts: an invite accept could otherwise seat the
 * caller in between, on a row nothing here holds.
 *
 * Any actor but a user signed in as themself is refused before the first
 * query, so nothing is locked for them.
 */
export async function lockChatReader(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  eventId: string,
  now?: Date,
): Promise<ChatReader> {
  const userId = sessionUserId(actor);

  if (userId === null) {
    throw chatReadRefusal('EVENT_CHAT_USER_REQUIRED');
  }

  await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${userId} FOR KEY SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM events WHERE id = ${eventId} FOR SHARE`);

  const attendees = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM event_attendees WHERE event_id = ${eventId} AND user_id = ${userId} FOR SHARE`,
  );

  if (attendees.length === 0) {
    throw chatReadRefusal('EVENT_CHAT_NOT_FOUND');
  }

  // `now` is passed on unset, so a host mute is judged after the wait for the
  // locks, which can outlast it.
  return requireChatReader(tx, actor, eventId, now);
}
