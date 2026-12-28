import type { Prisma } from '@bge/database';
import { NotificationType } from '@bge/database';

/*
 * What becomes of a chat message's notifications once they are written (#1551):
 * reading the chat marks them read, and deleting the message deletes the unread
 * ones. Joining, or being added back, moves a read position too and marks
 * nothing, since nobody read anything. The next read of the chat marks what
 * that left. Each write filters on the user and `read` first, so the
 * `(userId, read, createdAt)` index serves it, then on the payload by its JSON
 * path.
 */

const CHAT_NOTIFICATION_TYPES = [NotificationType.EventChatMention, NotificationType.EventChatReply];

type Notifications = Pick<Prisma.TransactionClient, 'notification'>;

/** How far a user has read an event chat. */
interface ChatMessagesRead {
  readonly eventId: string;

  /** The last message read, by its number, or 0 for none. */
  readonly through: number;

  readonly userId: string;
}

/**
 * Marks read the user's unread chat notifications of the messages up to and
 * including `through`. A mention edited into a message they had read stays
 * unread, since reading the chat again doesn't show it to them: its payload
 * says so, in `mentionedAfterRead`.
 *
 * It looks at every message up to there, not only at those just passed. So a
 * notification that an earlier marking failed on, or that being added back
 * moved the read position past, is marked by the next one.
 */
export async function markChatNotificationsRead(
  db: Notifications,
  { eventId, through, userId }: ChatMessagesRead,
): Promise<void> {
  if (through <= 0) {
    return;
  }

  await db.notification.updateMany({
    where: {
      userId,
      read: false,
      type: { in: CHAT_NOTIFICATION_TYPES },
      // A number at a JSON path compares as a number, so 10 follows 2.
      AND: [
        { payload: { path: ['eventId'], equals: eventId } },
        { payload: { path: ['chatMessageSequence'], lte: through } },
        // Written on every chat notification: one without it matches nothing here.
        { payload: { path: ['mentionedAfterRead'], equals: false } },
      ],
    },
    data: { read: true, readAt: new Date() },
  });
}

/**
 * Deletes the unread chat notifications of one message, held by any of
 * `userIds`. A read one stays.
 */
export async function deleteUnreadChatNotifications(
  db: Notifications,
  messageId: string,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) {
    return;
  }

  await db.notification.deleteMany({
    where: {
      userId: { in: [...userIds] },
      read: false,
      type: { in: CHAT_NOTIFICATION_TYPES },
      payload: { path: ['chatMessageId'], equals: messageId },
    },
  });
}
