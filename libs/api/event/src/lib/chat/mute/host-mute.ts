import type { Prisma } from '@bge/database';
import { isHostMuted } from '../chat-access';
import type { ChatFacts } from '../chat-facts';
import { CHAT_FACTS_SELECT, toChatFacts } from '../chat-facts';
import { ChatHostUnmutedEvent } from '../events/chat.events';

/** A host mute as the chat state holds it: both columns null for none. */
export interface HostMute {
  readonly hostMutedAt: Date | null;
  readonly hostMutedUntil: Date | null;
}

export const NO_HOST_MUTE: HostMute = { hostMutedAt: null, hostMutedUntil: null };

/**
 * The host mute that holds at `now`, as `chatAccess` reads it, or none. One
 * that has ended is none, so a snapshot of it reads as no host mute.
 */
export function heldAt(facts: ChatFacts, now: Date): HostMute {
  return isHostMuted(facts, now)
    ? { hostMutedAt: facts.hostMutedAt, hostMutedUntil: facts.hostMutedUntil }
    : NO_HOST_MUTE;
}

/**
 * Ends the host mute of an attendee whose event role now moderates the chat
 * (#1171), and answers the domain event to emit once the transaction commits,
 * or null when none was holding at `now`. Nobody who moderates can be muted,
 * or have a mute lifted (#1552), so one left stored would come back if they
 * stopped moderating. One past its end is cleared too, and not announced:
 * it held nothing.
 *
 * Run it after the event role is written, under the attendee's row lock
 * `FOR NO KEY UPDATE`. `ChatMuteService` takes the same lock before it reads
 * the event role, so the two take turns: a mute set first is ended here, and
 * one that comes second finds an attendee who moderates.
 */
export async function endHostMuteOfModeratorWithin(
  tx: Prisma.TransactionClient,
  attendeeId: string,
  now: Date,
): Promise<ChatHostUnmutedEvent | null> {
  const row = await tx.eventAttendee.findUnique({
    where: { id: attendeeId },
    select: { ...CHAT_FACTS_SELECT, eventId: true, userId: true },
  });

  // Only a user can be muted, so an attendee with no account has no mute to end.
  if (row === null || row.userId === null) {
    return null;
  }

  const facts = toChatFacts(row);

  if (!facts.grants.moderate || facts.hostMutedAt === null) {
    return null;
  }

  await tx.eventChatState.update({ where: { attendeeId }, data: NO_HOST_MUTE, select: { id: true } });

  const held = heldAt(facts, now);

  if (held.hostMutedAt === null) {
    return null;
  }

  const ids = { id: attendeeId, eventId: row.eventId, userId: row.userId };

  return new ChatHostUnmutedEvent({ ...ids, ...held }, { ...ids, ...NO_HOST_MUTE }, now);
}
