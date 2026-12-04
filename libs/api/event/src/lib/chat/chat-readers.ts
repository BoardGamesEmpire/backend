import type { Prisma } from '@bge/database';
import { decideChatAccess } from './chat-access';
import { CHAT_FACTS_SELECT, chatAttendeesWhere, toChatFacts } from './chat-facts';

/**
 * The user ids among `userIds` whose users can read the event chat now, in one
 * read however many are asked, and none for none (#1545). A repeated id counts
 * once.
 *
 * Each attendee is decided by `decideChatAccess`, from the facts their own
 * read of the chat would be decided from, so who is named here and who can
 * read never disagree. It applies no actor's ability, as `loadChatFacts`
 * doesn't. An anonymous user is left out, as `chatAccess` refuses one by their
 * actor. The column is read, where only true marks one, as it is when a
 * session's actor is made. `HUMAN_USER_WHERE` would also drop service accounts,
 * which `chatAccess` doesn't refuse.
 */
export async function chatReaders(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  userIds: readonly string[],
  now: Date = new Date(),
): Promise<ReadonlySet<string>> {
  if (userIds.length === 0) {
    return new Set();
  }

  const rows = await db.eventAttendee.findMany({
    where: { userId: { in: [...new Set(userIds)] }, ...chatAttendeesWhere(eventId) },
    select: { ...CHAT_FACTS_SELECT, userId: true, user: { select: { isAnonymous: true } } },
  });

  return new Set(
    rows.flatMap(({ user, userId, ...row }) =>
      userId !== null && user?.isAnonymous !== true && decideChatAccess(toChatFacts(row), now).canRead ? [userId] : [],
    ),
  );
}
