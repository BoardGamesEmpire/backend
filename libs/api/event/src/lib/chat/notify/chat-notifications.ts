import type { Prisma } from '@bge/database';
import { NotificationType } from '@bge/database';

/*
 * What becomes of a chat message's notifications once they are written (#1551):
 * reading the chat marks them read, and deleting the message deletes the unread
 * ones. Joining, or being added back, moves a read position too and marks
 * nothing, since nobody read anything. Each write filters on the user and `read` first, so the
 * `(userId, read, createdAt)` index serves it, then on the payload by its JSON
 * path.
 */

const CHAT_NOTIFICATION_TYPES = [NotificationType.EventChatMention, NotificationType.EventChatReply];

type Notifications = Pick<Prisma.TransactionClient, 'notification'>;

/** The chat messages a user's read position has just passed. */
interface ChatMessagesRead {
  /** Where the read position was: this message and those before it are not marked. */
  readonly after: number;

  readonly eventId: string;

  /** The last message passed, by its number. */
  readonly through: number;

  readonly userId: string;
}

/**
 * Marks read the user's unread chat notifications of messages above `after`, up
 * to and including `through`. Only what a read position has just passed counts,
 * so a mention edited into a message read long ago stays unread.
 */
export async function markChatNotificationsRead(
  db: Notifications,
  { after, eventId, through, userId }: ChatMessagesRead,
): Promise<void> {
  if (through <= after) {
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
        { payload: { path: ['chatMessageSequence'], gt: after } },
        { payload: { path: ['chatMessageSequence'], lte: through } },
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
