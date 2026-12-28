import type { Actor } from '@bge/actor-context';
import { emitAfterCommit } from '@bge/actor-context';
import type { ChatMarkdown, RenderedChatMessage } from '@bge/content-format';
import { prepareChatMarkdown } from '@bge/content-format';
import { Action, createOrReplay, DatabaseService, normalizeClientRequestId, Prisma, ResourceType } from '@bge/database';
import { logFailure } from '@bge/logger';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { DEFAULT_PAGE_SIZE } from '@bge/shared';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { lockChatReader } from './chat-lock';
import type { ChatMessageRow } from './chat-message.view';
import { CHAT_MESSAGE_SELECT, toChatMessageDtos } from './chat-message.view';
import { chatReaders } from './chat-readers';
import type { ChatReader } from './chat-refusals';
import {
  assertMayPost,
  chatCursorConflict,
  chatDeleteNotAllowed,
  chatMessageDeleted,
  chatMessageEmpty,
  chatMessageNotFound,
  chatNotAuthor,
  chatOccurrenceNotFound,
  chatReadRefusal,
  chatReplyNotFound,
  chatTooManyMentions,
  requireChatReader,
  requireChatUserId,
} from './chat-refusals';
import { nextChatSequence } from './chat-sequence';
import type { ChatHistoryDto } from './dto/chat-history.dto';
import type { ChatMessageDto } from './dto/chat-message.dto';
import type { EditChatMessageDto } from './dto/edit-chat-message.dto';
import type { ListChatMessagesQueryDto } from './dto/list-chat-messages.query.dto';
import type { SendChatMessageDto } from './dto/send-chat-message.dto';
import { MAX_CHAT_MENTIONS } from './dto/send-chat-message.dto';
import type { ChatMessageSnapshot } from './events/chat.events';
import {
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageRemovedEvent,
  ChatMessageSentEvent,
} from './events/chat.events';
import { markChatNotificationsRead } from './notify/chat-notifications';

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

  /** The message to store, as rendered for {@link readers}: its text, and whom that mentions. */
  readonly stored: RenderedChatMessage;
}

/** A chat message to write, as its send read it before the transaction. */
interface NewMessage {
  readonly authorId: string;
  readonly clientRequestId: string | undefined;
  readonly eventId: string;
  readonly occurrenceId: string | null;

  /**
   * The message replied to, as the caller's ability reads it: by its id, in
   * this event, within the ceiling. Null for no reply.
   */
  readonly replyTo: Prisma.EventChatMessageWhereInput | null;

  readonly text: PreparedText;
}

/** A chat message to change, in its event, and the user who asked. */
interface MessageChange {
  readonly eventId: string;
  readonly messageId: string;
  readonly userId: string;
}

/** A chat message's new text, as its edit read it before the transaction. */
interface MessageEdit extends MessageChange {
  readonly text: PreparedText;
}

/**
 * What a delete or a reaction reads of a message: what it is judged by and what
 * its events keep of it, and never its text (#1545).
 */
export const SNAPSHOT_SELECT = {
  id: true,
  eventId: true,
  authorId: true,
  sequence: true,
  deletedAt: true,
} as const satisfies Record<keyof ChatMessageSnapshot, true>;

/** A chat message before and after its delete. */
interface DeletedMessage {
  readonly after: ChatMessageSnapshot;
  readonly before: ChatMessageSnapshot;

  /** Whether someone other than its author deleted it, which is moderation. */
  readonly moderated: boolean;
}

/** The message a send answers, and what to announce of it. */
interface WrittenMessage {
  readonly id: string;

  /** The author's read position before the send moved it, or 0 for none or where it wrote nothing. */
  readonly readBefore: number;

  /** Null where the send wrote nothing, answering a message its key already holds. */
  readonly sent: ChatMessageSnapshot | null;
}

/**
 * The chat messages of an event chat (#1545). A send, an edit and a delete ask
 * the caller's access to the chat first, and ask it again in their own
 * transaction, under the locks `lockChatReader` takes. A read of history asks
 * it once, first.
 *
 * Each write announces what it changed once its transaction has committed, and
 * before the message is read back to be answered, so a write that rolls back
 * announces nothing, and one that can't be answered is still announced.
 *
 * Nothing here logs or emits a message's text. A log line names ids only.
 */
@Injectable()
export class ChatMessageService {
  private readonly logger = new Logger(ChatMessageService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly scopeComposer: ScopeComposer,
    private readonly abilityService: AbilityService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Sends a chat message as the caller, and answers it as every reader of the
   * chat is served it.
   *
   * The caller must be able to read the chat before the client request id is
   * looked up: a send repeated by someone removed from the event since answers
   * 404, never their message. A repeat answers the message as it stands now
   * and does nothing else. It needs reading only, so a send that succeeded
   * still answers once the event is cancelled or its author is under a host
   * mute (ADR 0002).
   *
   * A new message is refused before its transaction where it can be. Its
   * Markdown is parsed and rendered there too, with no lock held, except for a
   * second render by {@link textUnderLock}.
   *
   * A reply is to a message the caller may read: one the ability hides is
   * refused as one not in the chat.
   *
   * A send that wrote a message emits `ChatMessageSentEvent`. A repeat, and a
   * send that answers the message its key already names, emit nothing (#1546).
   *
   * Sending moves the author's read position to their message, so the chat
   * notifications it passes are marked read, as a raise marks them (#1551).
   * That follows the commit, here and in no listener: no domain event carries
   * a read position. A failure to mark is logged, and the send still answers.
   */
  async send(actor: Actor | null, eventId: string, dto: SendChatMessageDto): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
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
          replyTo: dto.replyToId == null ? null : this.readableMessage(eventId, dto.replyToId),
          text: await prepareText(this.db, eventId, dto.body),
        };

        const { id, sent, readBefore } = await this.db.$transaction((tx) => writeMessage(tx, actor, message));

        if (sent !== null) {
          this.announce(ChatMessageSentEvent.eventName, new ChatMessageSentEvent(sent, initiatedAt), id);
          await this.markPassed(eventId, authorId, readBefore, sent.sequence);
        }

        return this.readMessage(id);
      },
    });

    const [message] = await this.served(eventId, [row]);

    return message;
  }

  /**
   * A page of the event chat's history, for a caller who can read it (#1545).
   *
   * `actor` must be the request's own: the chat's access is read for it, but
   * the ability the page is held to is the request's current one.
   *
   * The access says who may read the chat, and is read live. The ability says
   * what the caller reads of its messages, from the grants and direct denials
   * in the request's graph. They can part: the graph may be cached from before
   * the caller joined, or hold a direct denial of chat messages with no
   * condition, which no route writes today. (A denial of the shipped
   * `read:event_chat_message` denies nothing: its condition names the event,
   * which a direct permission is rendered without.) A read under such an
   * ability would answer 200 with an empty page, which a client takes for no
   * messages. So the ability is asked, for a message of this event, and a
   * reader it denies is refused 403 `EVENT_CHAT_READ_NOT_ALLOWED` before any
   * message is read. A denial pinned to one message leaves it off the page,
   * and out of the replies to it ({@link served}).
   *
   * The `where` keeps the ability's ceiling even where it reads nothing, so
   * the check is not the only thing holding the read. The event is part of it
   * too, so another event's `occurrenceId`, or one that is no occurrence's,
   * lists nothing, alike.
   *
   * One row past the limit is read and cut, to tell whether the page has more
   * with no count.
   */
  async history(actor: Actor | null, eventId: string, query: ListChatMessagesQueryDto): Promise<ChatHistoryDto> {
    // Refused with no query: it is a mistake in the request, and says nothing of the chat.
    if (query.before !== undefined && query.after !== undefined) {
      throw chatCursorConflict();
    }

    await requireChatReader(this.db, actor, eventId);

    if (!this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { eventId })) {
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const ascending = query.after !== undefined;

    const rows = await this.db.eventChatMessage.findMany({
      where: this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, {
        eventId,
        ...(query.before !== undefined && { sequence: { lt: query.before } }),
        ...(query.after !== undefined && { sequence: { gt: query.after } }),
        ...(query.occurrenceId !== undefined && { occurrenceId: query.occurrenceId }),
      }),
      select: CHAT_MESSAGE_SELECT,
      orderBy: { sequence: ascending ? 'asc' : 'desc' },
      take: limit + 1,
    });

    return {
      messages: await this.served(eventId, rows.slice(0, limit)),
      pagination: { hasMore: rows.length > limit, limit },
    };
  }

  /**
   * The message as it stands now, as the caller is served it: the answer of a
   * write to it, once the write has committed. It reads the message by its id
   * alone, so ask the caller's access to the chat, and that they read the
   * message, first.
   */
  async answer(eventId: string, id: string): Promise<ChatMessageDto> {
    const [message] = await this.served(eventId, [await this.readMessage(id)]);

    return message;
  }

  /**
   * One chat message as every reader of the whole chat sees it, or null when
   * the event has none by that id (#1546). It clips nothing to an ability, so
   * only the chat's live topic may send it on: that admits only who reads the
   * whole chat.
   */
  async forEveryReader(eventId: string, messageId: string): Promise<ChatMessageDto | null> {
    const row = await this.db.eventChatMessage.findFirst({
      where: { id: messageId, eventId },
      select: CHAT_MESSAGE_SELECT,
    });

    if (row === null) {
      return null;
    }

    const [message] = await toChatMessageDtos(this.db, eventId, [row]);

    return message;
  }

  /**
   * Whether the acting actor reads every message of the event chat (#1546).
   * The chat's live topic admits only whoever this says yes to, since a frame
   * goes to every subscriber and can't leave a message out for one of them. It
   * reads the ambient ability, which the live namespace primes as the
   * subscriber, and it is not the chat's access: ask `chatAccess` first.
   *
   * It is narrower than {@link history}, which serves whoever reads some of the
   * chat and leaves out the rest. Two checks, because a direct permission
   * pinned to one message can narrow the ceiling either way:
   * - A message not written yet, which has no id, must be readable, so an
   *   allow pinned to one that exists can't stand for the chat.
   * - Every message the chat holds must be readable, which catches a denial
   *   pinned to one. Both counts come from one snapshot, so a message sent
   *   between them can't skew the comparison.
   *
   * The second check is skipped where no rule looks past the event, since every
   * message then gets the first one's answer. That is everyone with no direct
   * denial, so re-checking a long chat's many subscribers counts nothing.
   *
   * Messages written later are covered for what a direct permission can hold,
   * which is a message id. A denial conditioned on anything else would match
   * nothing until such a message exists; no permission row can carry one.
   */
  async isWholeChatReadable(eventId: string): Promise<boolean> {
    if (!this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { id: '', eventId })) {
      return false;
    }

    if (this.readTurnsOnEventAlone()) {
      return true;
    }

    const [total, readable] = await this.db.$transaction(
      [
        this.db.eventChatMessage.count({ where: { eventId } }),
        this.db.eventChatMessage.count({
          where: this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, { eventId }),
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return readable === total;
  }

  /**
   * Edits the text of the caller's own chat message, and answers it as every
   * reader of the chat is served it.
   *
   * The edit is refused before its transaction where it can be, so nothing is
   * parsed and nothing is locked for one that was never allowed.
   * {@link editMessage} judges it again under the locks.
   *
   * An edit of a message to the text it would be stored as writes nothing, so
   * it isn't marked as edited. Mentions are settled anew, as a send's are: a
   * mention of a user who can no longer read the chat becomes text, even where
   * the stored text is sent back unchanged. Stored text keeps no label, so
   * `<@id>` would become `@id`. A client prefilling a mention sends
   * `<@id|Name>` using the names in `mentions`, which becomes `@Name`.
   *
   * An edit that writes emits `ChatMessageEditedEvent`; one that changes
   * nothing emits nothing (#1546).
   */
  async edit(
    actor: Actor | null,
    eventId: string,
    messageId: string,
    dto: EditChatMessageDto,
  ): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
    const change: MessageChange = { eventId, messageId, userId: requireChatUserId(actor) };
    const access = await requireChatReader(this.db, actor, eventId);
    await requireEditable(this.db, access, change);

    const edit: MessageEdit = { ...change, text: await prepareText(this.db, eventId, dto.body) };
    const edited = await this.db.$transaction((tx) => editMessage(tx, actor, edit));

    if (edited !== null) {
      this.announce(
        ChatMessageEditedEvent.eventName,
        new ChatMessageEditedEvent(edited, edited, initiatedAt),
        messageId,
      );
    }

    return this.answer(eventId, messageId);
  }

  /**
   * Deletes a chat message, leaving the placeholder it answers: its author may
   * with the delete-own grant, and a host, co-host or event moderator may delete
   * anyone's. Neither needs to post, so it works under a host mute and in a
   * cancelled or archived event.
   *
   * A message deleted already answers its placeholder, to someone who may
   * delete it, and nothing is written.
   *
   * A delete that writes emits `ChatMessageDeletedEvent` (#1546). One of
   * someone else's message, or of one whose author's account is gone, is
   * moderation, and is audited too, through `ChatMessageRemovedEvent`, emitted
   * first (#1545).
   */
  async remove(actor: Actor | null, eventId: string, messageId: string): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
    const userId = requireChatUserId(actor);
    await requireChatReader(this.db, actor, eventId);

    const deleted = await this.db.$transaction((tx) => deleteMessage(tx, actor, { eventId, messageId, userId }));

    if (deleted !== null) {
      const { after, before, moderated } = deleted;

      if (moderated) {
        this.announce(
          ChatMessageRemovedEvent.eventName,
          new ChatMessageRemovedEvent(before, after, initiatedAt),
          messageId,
        );
      }

      this.announce(
        ChatMessageDeletedEvent.eventName,
        new ChatMessageDeletedEvent(before, after, initiatedAt),
        messageId,
      );
    }

    return this.answer(eventId, messageId);
  }

  /** Emits a message's domain event for a change that has committed (#245). */
  private announce(name: string, event: object, messageId: string): void {
    emitAfterCommit(this.eventEmitter, this.logger, name, event, `message ${messageId}`);
  }

  /** Marks read the chat notifications of the messages a send has just moved its author past (#1551). */
  private async markPassed(eventId: string, userId: string, after: number, through: number): Promise<void> {
    try {
      await markChatNotificationsRead(this.db, { after, eventId, through, userId });
    } catch (error) {
      logFailure(this.logger, `Failed to mark chat notifications read eventId=${eventId} userId=${userId}`, error);
    }
  }

  /**
   * Whether every rule on reading a chat message is conditioned on the event
   * at most, so that all the messages of one chat get the same answer (#1546).
   * A condition it doesn't recognise counts as looking further.
   */
  private readTurnsOnEventAlone(): boolean {
    return this.abilityService
      .getCurrentAbilities()
      .flatMap((ability) => ability.rulesFor(Action.read, ResourceType.EventChatMessage))
      .every(({ conditions }) => Object.keys(conditions ?? {}).every((key) => key === 'eventId'));
  }

  /**
   * Messages through the view, as the caller is served them: a message
   * replied to that the request's ability doesn't read carries no text and no
   * author, as its own place in the history would show nothing (#1545). The
   * parents are read in one query, within the ceiling the history is held
   * to, and only for rows that reply to anything.
   */
  private async served(eventId: string, rows: readonly ChatMessageRow[]): Promise<ChatMessageDto[]> {
    const parentIds = [...new Set(rows.flatMap(({ replyTo }) => (replyTo === null ? [] : [replyTo.id])))];

    if (parentIds.length === 0) {
      return toChatMessageDtos(this.db, eventId, rows);
    }

    const readable = await this.db.eventChatMessage.findMany({
      where: this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, {
        eventId,
        id: { in: parentIds },
      }),
      select: { id: true },
    });
    const read = new Set(readable.map(({ id }) => id));

    return toChatMessageDtos(this.db, eventId, rows, new Set(parentIds.filter((id) => !read.has(id))));
  }

  /** The where a message is found by as the caller's ability reads it: by id, in this event, within the ceiling. */
  private readableMessage(eventId: string, id: string): Prisma.EventChatMessageWhereInput {
    return this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, { id, eventId });
  }

  /**
   * A message as it stands now, as the view reads one. A write reads it once
   * its transaction has ended: in a send's, the read of the author and of the
   * message replied to would keep every other send to the event waiting on
   * the counter.
   *
   * Only a hard delete of the event removes a message's row, and it takes the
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
 * counted before anyone is looked up, so that refusal says nothing of who reads
 * the chat, and what {@link storedText} refuses.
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
 * The text to store for a message, and the ids of the users it mentions, with
 * a mention kept only for a user in `readers`. Refuses one with nothing that
 * can be shown: blank, reduced to nothing, as an image alone is, or text that
 * can't be stored.
 */
function storedText(markdown: ChatMarkdown, readers: ReadonlySet<string>): RenderedChatMessage {
  const rendered = markdown.render(readers);

  if (rendered.body === '') {
    throw chatMessageEmpty();
  }

  return rendered;
}

/**
 * The text to store, under the locks `lockChatReader` took, for a message
 * prepared before them. Who of the mentioned can read the chat is read again,
 * with the event's row held, so its policy can't change under this read. If a
 * removal, an RSVP or a policy edit has changed who they are, the text is
 * rendered again for those who read the chat now, so a mention of anyone else
 * is stored as text. Rendering parses what it wrote, and only then is anything
 * parsed while a lock is held. The mentioned users' own rows are not held: one
 * who stops reading the chat after this read is as one who stops after the
 * write, and their mention stays.
 */
async function textUnderLock(
  tx: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  text: PreparedText,
): Promise<RenderedChatMessage> {
  const readers = await chatReaders(tx, eventId, text.markdown.mentionIds);

  return areSameUsers(readers, text.readers) ? text.stored : storedText(text.markdown, readers);
}

/** Whether two sets hold the same users. */
function areSameUsers(users: ReadonlySet<string>, others: ReadonlySet<string>): boolean {
  return users.size === others.size && [...users].every((userId) => others.has(userId));
}

/**
 * Writes a new chat message in the send's own transaction, and answers its id
 * and what to announce of it (#1545). The post is judged again, from the access
 * read under the locks.
 *
 * A post refused there may be the duplicate of a send that committed after
 * this one looked its key up: the cancel or host mute that refuses it waited
 * on that send's locks, so its message is committed by now. A key that names
 * a message answers that message, as a replay does, which needs reading only
 * (ADR 0002). Only a refused post looks, so a send that may post asks nothing
 * more.
 *
 * `nextChatSequence`'s lock makes every other send to the event wait until
 * this transaction ends, so nothing comes after it but the two writes. The
 * message is never written before its number is taken.
 */
async function writeMessage(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  message: NewMessage,
): Promise<WrittenMessage> {
  const { authorId, clientRequestId, eventId, text } = message;

  const reader = await lockChatReader(tx, actor, eventId);

  if (!reader.post.allowed && clientRequestId !== undefined) {
    const sent = await tx.eventChatMessage.findUnique({
      where: { eventId_authorId_clientRequestId: { eventId, authorId, clientRequestId } },
      select: { id: true },
    });

    if (sent !== null) {
      return { id: sent.id, sent: null, readBefore: 0 };
    }
  }

  assertMayPost(reader.post);

  const { body, mentionIds } = await textUnderLock(tx, eventId, text);
  const replyToId = await replyTarget(tx, message.replyTo);
  const occurrenceTag = await occurrenceTagOf(tx, eventId, message.occurrenceId);
  // Read before the counter is locked, so nothing is added under its lock.
  const chatState = await tx.eventChatState.findUnique({
    where: { attendeeId: reader.attendeeId },
    select: { lastReadSequence: true },
  });
  const sequence = await nextChatSequence(tx, eventId);

  const { id } = await tx.eventChatMessage.create({
    data: {
      eventId,
      authorId,
      sequence,
      body,
      mentionedUserIds: [...mentionIds],
      replyToId,
      clientRequestId: clientRequestId ?? null,
      ...occurrenceTag,
    },
    select: { id: true },
  });

  await markReadThrough(tx, reader.attendeeId, sequence);

  return {
    id,
    sent: { id, eventId, authorId, sequence, deletedAt: null },
    readBefore: chatState?.lastReadSequence ?? 0,
  };
}

/**
 * The id of the message a new one replies to, once it is found in the event
 * chat. The event's id is part of the read, so a message of another event is
 * not found, and answers as one that was never there. So is one the caller's
 * ability doesn't read, whose ceiling is part of the read too. A deleted
 * message is found: a reply to one is allowed, and carries none of its text.
 */
async function replyTarget(
  tx: Prisma.TransactionClient,
  replyTo: Prisma.EventChatMessageWhereInput | null,
): Promise<string | null> {
  if (replyTo === null) {
    return null;
  }

  const target = await tx.eventChatMessage.findFirst({ where: replyTo, select: { id: true } });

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
 * message they just sent, up to which they have read. One upsert writes it
 * whether or not the attendee has a chat state yet.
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

/**
 * The text and place of a message the reader may edit, refusing in this order: 404 when
 * it isn't in this event chat, whether never there or another event's, 403 for
 * anyone but its author, a host, co-host or event moderator included, 409 once
 * it is deleted, then whatever `access.edit` refuses (#1545). It locks nothing:
 * run it once on the plain client and again under the locks.
 */
async function requireEditable(
  client: Pick<Prisma.TransactionClient, 'eventChatMessage'>,
  access: ChatReader,
  { eventId, messageId, userId }: MessageChange,
): Promise<{ readonly body: string | null; readonly sequence: number }> {
  const message = await client.eventChatMessage.findUnique({
    where: { id: messageId, eventId },
    select: { authorId: true, body: true, deletedAt: true, sequence: true },
  });

  if (message === null) {
    throw chatMessageNotFound();
  }

  if (message.authorId !== userId) {
    throw chatNotAuthor();
  }

  if (message.deletedAt !== null) {
    throw chatMessageDeleted();
  }

  assertMayPost(access.edit);

  return { body: message.body, sequence: message.sequence };
}

/**
 * Edits a chat message in the edit's own transaction (#1545), judged again by
 * {@link requireEditable} from the access read under the locks, and answers
 * what to announce of it, or null when the text is what is stored already.
 *
 * That check holds no lock on the message, so a delete, or another edit to the
 * same text, can still come before the write. The write's guard is in the
 * `where` with no `limit`, so it is checked again after a wait for either and
 * matches nothing, and {@link unwritten} tells the two apart. Without the text
 * in the guard, the second of two edits to the same text would count a
 * revision and announce an edit that changed nothing (#1546). The write alone
 * locks the message's row, and nothing is parsed or read while that row is
 * held: a write that matched nothing holds no row.
 */
async function editMessage(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  edit: MessageEdit,
): Promise<ChatMessageSnapshot | null> {
  const { eventId, messageId, text, userId } = edit;

  const access = await lockChatReader(tx, actor, eventId);
  const stored = await requireEditable(tx, access, edit);
  const { body, mentionIds } = await textUnderLock(tx, eventId, text);

  if (body === stored.body) {
    return null;
  }

  const { count } = await tx.eventChatMessage.updateMany({
    where: { id: messageId, eventId, authorId: userId, deletedAt: null, body: { not: body } },
    data: { body, mentionedUserIds: [...mentionIds], editedAt: new Date(), revision: { increment: 1 } },
  });

  if (count === 0) {
    return unwritten(tx, messageId);
  }

  return { id: messageId, eventId, authorId: userId, sequence: stored.sequence, deletedAt: null };
}

/**
 * Why an edit's write matched nothing, read after the wait that made it so:
 * 409 when a delete came first, or null when an edit to the same text did,
 * which leaves this one nothing to write or announce (#1546).
 */
async function unwritten(tx: Prisma.TransactionClient, messageId: string): Promise<null> {
  const message = await tx.eventChatMessage.findUnique({ where: { id: messageId }, select: { deletedAt: true } });

  if (message === null || message.deletedAt !== null) {
    throw chatMessageDeleted();
  }

  return null;
}

/**
 * Deletes a chat message in the delete's own transaction (#1545). Answers the
 * message before and after, and whether it was moderation: a delete of someone
 * else's message, or of one whose author's account is gone. Answers null where
 * this delete changed nothing, the message being deleted already or another
 * delete having come first.
 *
 * A message whose author's account is gone is nobody's own, so only whoever may
 * delete anyone's message may delete it. Whether the caller may is judged
 * before whether it is deleted already, so one who may not is refused either
 * way. Of two deletes at once one writes, by the guard {@link editMessage}
 * describes. The write alone locks the message's row. Only the erasing of its
 * reactions follows it: a reaction is added or removed under the same row's
 * lock, so none can land in between (#1548).
 */
async function deleteMessage(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  { eventId, messageId, userId }: MessageChange,
): Promise<DeletedMessage | null> {
  const access = await lockChatReader(tx, actor, eventId);
  const message = await tx.eventChatMessage.findUnique({
    where: { id: messageId, eventId },
    select: SNAPSHOT_SELECT,
  });

  if (message === null) {
    throw chatMessageNotFound();
  }

  const isOwn = message.authorId === userId;

  if (!access.moderates && !(isOwn && access.mayDeleteOwn)) {
    throw chatDeleteNotAllowed();
  }

  if (message.deletedAt !== null) {
    return null;
  }

  const deletedAt = new Date();
  const { count } = await tx.eventChatMessage.updateMany({
    where: { id: messageId, eventId, deletedAt: null },
    data: { body: null, mentionedUserIds: [], deletedAt, revision: { increment: 1 } },
  });

  // None written: another delete came first, and its events are the ones emitted.
  if (count === 0) {
    return null;
  }

  await tx.eventChatReaction.deleteMany({ where: { messageId } });

  return { before: message, after: { ...message, deletedAt }, moderated: !isOwn };
}
