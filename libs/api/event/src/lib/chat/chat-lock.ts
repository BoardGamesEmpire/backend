import type { Actor } from '@bge/actor-context';
import { Prisma } from '@bge/database';
import type { ChatReader } from './chat-refusals';
import { chatReadRefusal, requireChatReader, requireChatUserId } from './chat-refusals';

/**
 * Holds the event and the actor's attendee row as they are, and the actor's
 * account from being deleted, until the transaction ends, then answers the
 * actor's access read under those locks, throwing the coded refusal of a chat
 * they can't read (`requireChatReader`, #1545). Run it first in the write's
 * own transaction, and judge the write from the access it returns.
 *
 * The event's row waits on a cancel, an archive, a policy edit and the event's
 * delete, and the attendee's row on the actor's RSVP and on a host removing
 * them, since each updates its row: whichever comes second sees the first. A
 * removal deletes the attendee's event role while it holds their row, so which
 * role it is holds too. The lock order, why the user's row comes first, and why
 * it can't deadlock with the event's other writes are on `shareLiveEvent`.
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
 * actor in between, on a row nothing here holds.
 *
 * Any actor but a user signed in as themself is refused before the first
 * query, so nothing is locked for them.
 */
export async function lockChatReader(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  eventId: string,
): Promise<ChatReader> {
  const userId = requireChatUserId(actor);

  await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${userId} FOR KEY SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM events WHERE id = ${eventId} FOR SHARE`);

  const attendees = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM event_attendees WHERE event_id = ${eventId} AND user_id = ${userId} FOR SHARE`,
  );

  if (attendees.length === 0) {
    throw chatReadRefusal('EVENT_CHAT_NOT_FOUND');
  }

  // A host mute is judged at a moment read here, after the wait for the locks,
  // which can outlast it.
  return requireChatReader(tx, actor, eventId);
}
