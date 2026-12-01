import type { Actor } from '@bge/actor-context';
import type { ChatMarkdown } from '@bge/content-format';
import { prepareChatMarkdown } from '@bge/content-format';
import type { Prisma } from '@bge/database';
import { createOrReplay, DatabaseService, normalizeClientRequestId } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import { lockChatReader } from './chat-lock';
import type { ChatMessageRow } from './chat-message.view';
import { CHAT_MESSAGE_SELECT, toChatMessageDtos } from './chat-message.view';
import { chatReaders } from './chat-readers';
import {
  assertMayPost,
  chatMessageEmpty,
  chatOccurrenceNotFound,
  chatReadRefusal,
  chatReplyNotFound,
  chatTooManyMentions,
  requireChatReader,
  requireChatUserId,
} from './chat-refusals';
import { nextChatSequence } from './chat-sequence';
import type { ChatMessageDto } from './dto/chat-message.dto';
import type { SendChatMessageDto } from './dto/send-chat-message.dto';
import { MAX_CHAT_MENTIONS } from './dto/send-chat-message.dto';

/** The occurrence tag's columns, as a message is written with them (#1543). */
type OccurrenceTag = Pick<
  Prisma.EventChatMessageUncheckedCreateInput,
  'occurrenceId' | 'occurrenceLabel' | 'occurrenceStartDate' | 'occurrenceTagged'
>;

/** The tag of a message sent from no occurrence. */
const UNTAGGED = {
  occurrenceId: null,
  occurrenceTagged: false,
  occurrenceLabel: null,
  occurrenceStartDate: null,
} as const satisfies OccurrenceTag;

/** A message's text as it was read and rendered before its transaction, with no lock held. */
interface PreparedText {
  /** The message's Markdown, parsed once. */
  readonly markdown: ChatMarkdown;

  /** Who of the users the message mentions could read the chat when it was rendered. */
  readonly readers: ReadonlySet<string>;

  /** The text to store, as rendered for {@link readers}. */
  readonly stored: string;
}

/** A chat message to write, as its send read it before the transaction. */
interface NewMessage {
  readonly authorId: string;
  readonly clientRequestId: string | undefined;
  readonly eventId: string;
  readonly occurrenceId: string | null;
  readonly replyToId: string | null;
  readonly text: PreparedText;
}

/**
 * The chat messages of an event chat (#1545). A send asks the caller's access
 * to the chat first, and asks it again in its own transaction, under the locks
 * `lockChatReader` takes.
 *
 * Nothing here logs or emits a message's text. A log line names ids only.
 */
@Injectable()
export class ChatMessageService {
  private readonly logger = new Logger(ChatMessageService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Sends a chat message as the caller, and answers it as every reader of the
   * chat is served it.
   *
   * The caller must be able to read the chat before anything else is looked
   * at, the client request id included: a send repeated by someone removed
   * from the event since answers 404, never their message.
   *
   * The key is found within the caller's own messages in this event chat, so
   * the same key sent to another event is another send. A repeat answers the
   * message as it stands now, edited or deleted since, and does nothing else:
   * no check of posting, no write and no second read of access. It needs
   * reading only, so a send that succeeded still answers once the event is
   * cancelled or its author is under a host mute.
   *
   * A new message is refused before its transaction where it can be: a post
   * the access just read refuses, more than {@link MAX_CHAT_MENTIONS}
   * mentions, and a message with nothing to show. Its Markdown is parsed
   * there, and rendered for those of the mentioned who can read the chat
   * then, so no lock is held while Markdown is parsed. The one exception is a
   * message rendered again in the transaction, because who of the mentioned
   * can read the chat changed in between: rendering parses what it wrote, so
   * that parse runs under the transaction's share locks. The transaction's
   * steps are {@link writeMessage}'s.
   *
   * The message is read back as the view reads one once the transaction has
   * ended, so that read holds no lock, and answers the message as it stands
   * then, as a repeat's does.
   *
   * A send announces nothing: the events of a message sent, edited or deleted
   * come with their first listeners (#1546, #1551).
   */
  async send(actor: Actor | null, eventId: string, dto: SendChatMessageDto): Promise<ChatMessageDto> {
    const authorId = requireChatUserId(actor);
    const access = await requireChatReader(this.db, actor, eventId);
    const clientRequestId = normalizeClientRequestId(dto.clientRequestId);

    const { row } = await createOrReplay({
      clientRequestId,
      find: (key) =>
        this.db.eventChatMessage.findUnique({
          where: { eventId_authorId_clientRequestId: { eventId, authorId, clientRequestId: key } },
          select: CHAT_MESSAGE_SELECT,
        }),
      logger: this.logger,
      label: 'chat message send',
      create: async () => {
        // A post the access just read refuses is refused here, so nothing is
        // parsed and nothing is locked for it.
        assertMayPost(access.post);

        const message: NewMessage = {
          authorId,
          clientRequestId,
          eventId,
          occurrenceId: dto.occurrenceId ?? null,
          replyToId: dto.replyToId ?? null,
          text: await prepareText(this.db, eventId, dto.body),
        };

        const id = await this.db.$transaction((tx) => writeMessage(tx, actor, message));

        return this.readMessage(id);
      },
    });

    const [message] = await toChatMessageDtos(this.db, eventId, [row]);

    return message;
  }

  /**
   * A message just written, as the view reads one. It is read once its
   * transaction has ended: in it, the read of the author and of the message
   * replied to would keep every other send to the event waiting on the
   * counter.
   *
   * Only the event's own delete removes a message's row, and it takes the
   * whole chat with it. Should that land in between, the chat is no longer
   * there to find.
   */
  private async readMessage(id: string): Promise<ChatMessageRow> {
    const row = await this.db.eventChatMessage.findUnique({ where: { id }, select: CHAT_MESSAGE_SELECT });

    if (row === null) {
      throw chatReadRefusal('EVENT_CHAT_NOT_FOUND');
    }

    return row;
  }
}

/**
 * Reads a message's Markdown and renders the text to store, with no lock
 * held, for those of the mentioned who can read the chat now. It refuses what
 * needs no lock to refuse: more than {@link MAX_CHAT_MENTIONS} mentions,
 * counted before anyone is looked up, so the refusal says nothing of who reads
 * the chat, and a message with nothing to show.
 */
async function prepareText(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  body: string,
): Promise<PreparedText> {
  const markdown = prepareChatMarkdown(body);

  if (markdown.mentionIds.length > MAX_CHAT_MENTIONS) {
    throw chatTooManyMentions(MAX_CHAT_MENTIONS);
  }

  const readers = await chatReaders(db, eventId, markdown.mentionIds);

  return { markdown, readers, stored: storedText(markdown, readers) };
}

/**
 * The text to store for a message, with a mention kept only for a user in
 * `readers`. Refuses one with nothing left to show: blank, or reduced to
 * nothing, as an image alone is.
 */
function storedText(markdown: ChatMarkdown, readers: ReadonlySet<string>): string {
  const text = markdown.render(readers);

  if (text === '') {
    throw chatMessageEmpty();
  }

  return text;
}

/** Whether two sets hold the same users. */
function areSameUsers(users: ReadonlySet<string>, others: ReadonlySet<string>): boolean {
  return users.size === others.size && [...users].every((userId) => others.has(userId));
}

/**
 * Writes a new chat message in the send's own transaction, and answers its
 * id. In this order (#1545):
 *
 * 1. `lockChatReader` holds the event and the caller's attendee row as they
 *    are, and refuses someone who can no longer read the chat.
 * 2. The post is judged again, from the access read under those locks.
 * 3. Who of the mentioned can read the chat is read again. The event's row is
 *    held, so its policy can't change under this read. If they are who the
 *    text was rendered for, that text is stored. If not, a removal, an RSVP or
 *    a policy edit came in between, and the text is rendered again for those
 *    who read the chat now, so a mention of anyone else is stored as text.
 *    Only then is anything parsed while a lock is held. The mentioned users'
 *    own rows are not held: one who stops reading the chat after this read is
 *    as one who stops after the send, and their mention stays.
 * 4. The message replied to must be in this event chat, and the occurrence
 *    one of this event's. Both are plain reads.
 * 5. `nextChatSequence` hands out the message's number. Its lock makes every
 *    other send to the event wait until this transaction ends, so nothing
 *    comes after it but the two writes below.
 * 6. The message is written, never before its number is taken, and only its
 *    id is read back.
 * 7. The caller has read up to their own message, so their last read
 *    sequence moves to its number.
 */
async function writeMessage(tx: Prisma.TransactionClient, actor: Actor | null, message: NewMessage): Promise<string> {
  const { authorId, clientRequestId, eventId, text } = message;

  const reader = await lockChatReader(tx, actor, eventId);
  assertMayPost(reader.post);

  const readers = await chatReaders(tx, eventId, text.markdown.mentionIds);
  const body = areSameUsers(readers, text.readers) ? text.stored : storedText(text.markdown, readers);
  const replyToId = await replyTarget(tx, eventId, message.replyToId);
  const occurrenceTag = await occurrenceTagOf(tx, eventId, message.occurrenceId);
  const sequence = await nextChatSequence(tx, eventId);

  const { id } = await tx.eventChatMessage.create({
    data: { eventId, authorId, sequence, body, replyToId, clientRequestId: clientRequestId ?? null, ...occurrenceTag },
    select: { id: true },
  });

  await markReadThrough(tx, reader.attendeeId, sequence);

  return id;
}

/**
 * The id of the message a new one replies to, once it is found in the event
 * chat. The event's id is part of the read, so a message of another event is
 * not found, and answers as one that was never there. A deleted message is
 * found: a reply to one is allowed, and carries none of its text.
 */
async function replyTarget(
  tx: Prisma.TransactionClient,
  eventId: string,
  replyToId: string | null,
): Promise<string | null> {
  if (replyToId === null) {
    return null;
  }

  const target = await tx.eventChatMessage.findUnique({ where: { id: replyToId, eventId }, select: { id: true } });

  if (target === null) {
    throw chatReplyNotFound();
  }

  return target.id;
}

/**
 * The occurrence tag of a message sent from `occurrenceId`: the occurrence,
 * which must be one of the event's, with its label and start date as they
 * read now (#1543). The database doesn't check that the occurrence is the
 * event's, so this read does.
 *
 * It reads under the share lock on the event's row, which a write to the
 * event's occurrences waits on. So the occurrence is still there, and reads
 * the same, when the message is written.
 */
async function occurrenceTagOf(
  tx: Prisma.TransactionClient,
  eventId: string,
  occurrenceId: string | null,
): Promise<OccurrenceTag> {
  if (occurrenceId === null) {
    return UNTAGGED;
  }

  const occurrence = await tx.eventOccurrence.findUnique({
    where: { id: occurrenceId, eventId },
    select: { id: true, label: true, startDate: true },
  });

  if (occurrence === null) {
    throw chatOccurrenceNotFound();
  }

  return {
    occurrenceId: occurrence.id,
    occurrenceTagged: true,
    occurrenceLabel: occurrence.label,
    occurrenceStartDate: occurrence.startDate,
  };
}

/**
 * Moves an attendee's last read sequence to `sequence`, the number of the
 * message they just sent. One upsert writes it whether or not the attendee
 * has a chat state yet.
 *
 * The number is set, not raised. The counter's lock is still held, so
 * `sequence` is the highest number in the event chat, and no state can be
 * ahead of it.
 */
async function markReadThrough(tx: Prisma.TransactionClient, attendeeId: string, sequence: number): Promise<void> {
  await tx.eventChatState.upsert({
    where: { attendeeId },
    create: { attendeeId, lastReadSequence: sequence },
    update: { lastReadSequence: sequence },
    select: { id: true },
  });
}
