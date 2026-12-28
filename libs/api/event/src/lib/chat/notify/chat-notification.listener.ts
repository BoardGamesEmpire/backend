import { DatabaseService, NotificationType, Prisma } from '@bge/database';
import { SHOWN_NAME_SELECT, shownName } from '@bge/household';
import { logFailure } from '@bge/logger';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { chatReaders } from '../chat-readers';
import { ChatEvents } from '../constants';
import type { ChatMessageDeletedEvent, ChatMessageEditedEvent, ChatMessageSentEvent } from '../events/chat.events';
import { deleteUnreadChatNotifications, markChatNotificationsRead } from './chat-notifications';

/** What a message is judged by, read once its row is held. It reads none of the text. */
const NOTIFIED_SELECT = {
  author: { select: { id: true, ...SHOWN_NAME_SELECT } },
  deletedAt: true,
  event: { select: { title: true } },
  mentionedUserIds: true,
  notifyConsideredUserIds: true,
  replyTo: { select: { authorId: true } },
  sequence: true,
} as const satisfies Prisma.EventChatMessageSelect;

/** Which message to tell of, and whether this is its send or an edit of it. */
interface MessageToTell {
  readonly eventId: string;
  readonly messageId: string;
  readonly sent: boolean;
}

/** Who was told of a message and had not reached it when their read position was looked at. */
interface ToldUnread {
  readonly sequence: number;
  readonly userIds: readonly string[];
}

/**
 * Locks the accounts of these users `FOR KEY SHARE` until the transaction ends,
 * and answers which of them there still are (#1551). One deleted since the
 * chat's readers were read would fail its notification's foreign key, and roll
 * back what everyone else is told. A deletion that got there first is waited
 * for, and its user is left out. For those told, it is the lock that foreign
 * key takes anyway.
 */
async function lockAccounts(tx: Prisma.TransactionClient, userIds: ReadonlySet<string>): Promise<ReadonlySet<string>> {
  if (userIds.size === 0) {
    return new Set();
  }

  const accounts = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM users WHERE id IN (${Prisma.join([...userIds])}) FOR KEY SHARE`,
  );

  return new Set(accounts.map(({ id }) => id));
}

/**
 * Tells a person once that a chat message mentions them or replies to theirs,
 * as it is sent or edited, and takes the notification back, if unread, once the
 * message is deleted (#1551). The notification names the event, the message and
 * its author, and holds none of its text.
 *
 * The message's row records everyone considered, told or not. The handlers of a
 * send and of an edit hold that row while they read the record and add to it,
 * so whichever of two comes second finds the first's, and nobody is told twice.
 * An edit can be handled before its own send, and one rule for both keeps a
 * reply a reply then.
 *
 * The write has committed and been answered by then, so a failure is one error
 * log, naming ids. One that stops the telling writes nothing, so a later edit
 * of the message tries again.
 */
@Injectable()
export class ChatNotificationListener {
  private readonly logger = new Logger(ChatNotificationListener.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Deletes the unread notifications of everyone the message records, then
   * empties the record.
   *
   * The list is read here, after the delete has committed, with no lock. The
   * delete's write waited for any handler holding the message's row, so that
   * handler has either committed, and its list is what is read, or finds the
   * message deleted and writes nothing. Read in the delete's own transaction,
   * before its write, the list could be stale, and deleting notifications there
   * would wait on their rows while holding the event's, which deleting a
   * recipient's account can want in turn.
   */
  @OnEvent(ChatEvents.MessageDeleted, { async: true })
  async handleDeleted({ after }: ChatMessageDeletedEvent): Promise<void> {
    try {
      const message = await this.db.eventChatMessage.findUnique({
        where: { id: after.id },
        select: { notifyConsideredUserIds: true },
      });

      if (message === null || message.notifyConsideredUserIds.length === 0) {
        return;
      }

      await deleteUnreadChatNotifications(this.db, after.id, message.notifyConsideredUserIds);
      await this.db.eventChatMessage.update({
        where: { id: after.id },
        data: { notifyConsideredUserIds: [] },
        select: { id: true },
      });
    } catch (error) {
      this.failed('delete the notifications of a chat message', after.eventId, after.id, error);
    }
  }

  @OnEvent(ChatEvents.MessageEdited, { async: true })
  async handleEdited({ after }: ChatMessageEditedEvent): Promise<void> {
    await this.tell({ eventId: after.eventId, messageId: after.id, sent: false });
  }

  @OnEvent(ChatEvents.MessageSent, { async: true })
  async handleSent({ after }: ChatMessageSentEvent): Promise<void> {
    await this.tell({ eventId: after.eventId, messageId: after.id, sent: true });
  }

  private async tell(message: MessageToTell): Promise<void> {
    const { eventId, messageId } = message;
    let told: ToldUnread | null;

    try {
      told = await this.db.$transaction((tx) => this.tellUnconsidered(tx, message));
    } catch (error) {
      this.failed('notify of a chat message', eventId, messageId, error);
      return;
    }

    try {
      await this.markReached(eventId, told);
    } catch (error) {
      this.failed('mark chat notifications read', eventId, messageId, error);
    }
  }

  /**
   * Marks the message's notification read for whoever among those told has
   * reached the message since their read position was looked at, however they
   * were told. Someone already at or past it then is left out: only a mention
   * edited in can have told them, and it stays unread.
   *
   * A raise writes the position, then marks. This commits its rows, then reads
   * the positions again and marks. Whichever of the two runs second sees what
   * the other wrote, so neither takes a lock. A send, which moves its author's
   * position, writes and marks in the same order.
   */
  private async markReached(eventId: string, told: ToldUnread | null): Promise<void> {
    if (told === null || told.userIds.length === 0) {
      return;
    }

    const { sequence, userIds } = told;
    const reached = await this.db.eventAttendee.findMany({
      where: { eventId, userId: { in: [...userIds] }, chatState: { lastReadSequence: { gte: sequence } } },
      select: { userId: true },
    });

    for (const { userId } of reached) {
      // The read keeps only the rows of the users asked for. The types don't know.
      if (userId !== null) {
        await markChatNotificationsRead(this.db, { after: sequence - 1, eventId, through: sequence, userId });
      }
    }
  }

  private failed(action: string, eventId: string, messageId: string, error: unknown): void {
    logFailure(this.logger, `Failed to ${action} eventId=${eventId} messageId=${messageId}`, error);
  }

  /**
   * Writes the notifications of whoever hasn't been considered for this
   * message, and the record that they now have been, in one transaction, and
   * answers whom it told that had not reached the message yet. A message
   * deleted since, or whose author's account is gone, tells nobody.
   *
   * The candidates are who it mentions and the author of the message it
   * replies to, for a send and an edit alike. So the send records that author,
   * told or not, and an edit handled after it finds nothing to say about the
   * reply. Whoever can't read the chat now, or has muted it, is told nothing.
   * Nor is one who has read past the message, of a reply or of a send. An edit
   * tells a mention to someone who has, since they read it before it named
   * them. One small gap is accepted: a mention that an edit handled first
   * tells of isn't held back by a read position already past it.
   *
   * `revision` stays as it is, since nothing served changes.
   */
  private async tellUnconsidered(
    tx: Prisma.TransactionClient,
    { eventId, messageId, sent }: MessageToTell,
  ): Promise<ToldUnread | null> {
    // The lock a reaction takes: it leaves the row's key alone, so a reply's
    // foreign key doesn't wait on it.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM event_chat_messages WHERE id = ${messageId} FOR NO KEY UPDATE`);
    const message = await tx.eventChatMessage.findUnique({ where: { id: messageId }, select: NOTIFIED_SELECT });

    if (message === null || message.deletedAt !== null || message.author === null) {
      return null;
    }

    const { author, sequence } = message;
    const repliedTo = message.replyTo?.authorId ?? null;
    const considered = new Set(message.notifyConsideredUserIds);
    const candidates = [...new Set([...message.mentionedUserIds, ...(repliedTo === null ? [] : [repliedTo])])].filter(
      (userId) => userId !== author.id && !considered.has(userId),
    );

    if (candidates.length === 0) {
      return null;
    }

    const readers = await chatReaders(tx, eventId, candidates);
    const states = await tx.eventAttendee.findMany({
      where: { eventId, userId: { in: [...readers] } },
      select: { userId: true, chatState: { select: { chatMutedAt: true, lastReadSequence: true } } },
    });
    const accounts = await lockAccounts(tx, readers);
    const payload = {
      authorId: author.id,
      authorName: shownName(author),
      chatMessageId: messageId,
      chatMessageSequence: sequence,
      eventId,
      eventTitle: message.event.title,
    };

    const readAlready = new Set(
      states.filter(({ chatState }) => (chatState?.lastReadSequence ?? 0) >= sequence).map(({ userId }) => userId),
    );
    const inputs = states.flatMap(({ chatState, userId }) => {
      const isReply = userId === repliedTo;
      const hasReadIt = readAlready.has(userId);

      // The read keeps only the readers' rows, which have a user. The types don't know.
      if (
        userId === null ||
        !accounts.has(userId) ||
        (chatState?.chatMutedAt ?? null) !== null ||
        (hasReadIt && (isReply || sent))
      ) {
        return [];
      }

      const type = isReply ? NotificationType.EventChatReply : NotificationType.EventChatMention;

      return [{ userId, type, payload }];
    });

    await this.notifications.createMany(inputs, tx);
    await tx.eventChatMessage.update({
      where: { id: messageId },
      data: { notifyConsideredUserIds: [...considered, ...candidates] },
      select: { id: true },
    });

    return { sequence, userIds: inputs.map(({ userId }) => userId).filter((userId) => !readAlready.has(userId)) };
  }
}
