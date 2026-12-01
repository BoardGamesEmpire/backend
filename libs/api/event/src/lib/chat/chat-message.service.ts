import type { Actor } from '@bge/actor-context';
import { emitAfterCommit } from '@bge/actor-context';
import type { ChatMarkdown } from '@bge/content-format';
import { prepareChatMarkdown } from '@bge/content-format';
import type { Prisma } from '@bge/database';
import { Action, createOrReplay, DatabaseService, normalizeClientRequestId, ResourceType } from '@bge/database';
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
import { ChatMessageRemovedEvent } from './events/chat.events';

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
 * What a delete reads of a message: what it is judged by and what the audit
 * log keeps of it, and never its text (#1545).
 */
const REMOVAL_SELECT = {
  id: true,
  eventId: true,
  authorId: true,
  sequence: true,
  deletedAt: true,
} as const satisfies Prisma.EventChatMessageSelect;

/** A chat message as {@link REMOVAL_SELECT} reads it. */
type RemovalRow = Prisma.EventChatMessageGetPayload<{ select: typeof REMOVAL_SELECT }>;

/** A chat message before and after someone else deleted it. */
interface ModeratedMessage {
  readonly after: RemovalRow;
  readonly before: RemovalRow;
}

/**
 * The chat messages of an event chat (#1545). A send, an edit and a delete ask
 * the caller's access to the chat first, and ask it again in their own
 * transaction, under the locks `lockChatReader` takes. A read of history asks
 * it once, first.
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
   * A send announces nothing: the event of a message sent comes with its first
   * listeners (#1546, #1551).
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
   * A page of the event chat's history, for a caller who can read it (#1545).
   *
   * `actor` must be the request's own. The chat's access is read for it, but
   * the ability the page is held to is the request's current one, which the
   * composer and the check below read from the request and not from `actor`.
   *
   * The caller is refused as a send refuses them, before anything of the chat
   * is read. A page named both before and after a sequence is refused first of
   * all, with no query: it is a mistake in the request, and says nothing of the
   * chat.
   *
   * The access says who may read the chat, from the event's policy, the
   * caller's RSVP and their event role's read grant, all read live. The ability
   * says what the caller reads of its messages, from the grants in the
   * request's graph together with the direct denials. They can part: a direct
   * denial on the chat, which an operator may keep on purpose, or a cached
   * graph older than the caller's join. A read under such an ability would
   * answer 200 with an empty page, which a client takes for no messages. So the
   * ability is asked, for a message of this event, and a reader it denies is
   * refused 403 `EVENT_CHAT_READ_NOT_ALLOWED` before any message is read.
   *
   * The sequence is the cursor, so every read is ordered by it and none skips:
   * `before` reads the messages below it, newest first, `after` the messages
   * above it, oldest first, and neither reads the newest, newest first. The
   * messages are answered in the order they were read. One more than the limit
   * is read, and that extra message is cut and only tells whether the page has
   * more, so no count is taken.
   *
   * The `where` is the one `ScopeComposer` composes for a read of the chat's
   * messages, with the event as its own scope: the event's messages, within
   * what the caller's ability reads of them. A ceiling that reads nothing is
   * kept in it, so the check above is not the only thing holding the read.
   *
   * `occurrenceId` keeps the messages tagged with that occurrence. The event
   * is part of the same `where`, so the id of another event's occurrence, or
   * of none, lists nothing, and nothing is looked up that would tell the two
   * apart. A deleted message is on the page, with none of its text.
   */
  async history(actor: Actor | null, eventId: string, query: ListChatMessagesQueryDto): Promise<ChatHistoryDto> {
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
      messages: await toChatMessageDtos(this.db, eventId, rows.slice(0, limit)),
      pagination: { hasMore: rows.length > limit, limit },
    };
  }

  /**
   * Edits the text of the caller's own chat message, and answers it as every
   * reader of the chat is served it.
   *
   * The edit is refused before its transaction where it can be, as a send is:
   * a caller who can't read the chat, then what {@link requireEditable}
   * refuses, then the text {@link prepareText} refuses. So nothing is parsed
   * and nothing is locked for an edit that was never allowed, and the Markdown
   * is parsed and rendered with no lock held. What the plain reads let through
   * is judged again under the locks, by {@link editMessage}.
   *
   * An edit of a message to the text it would be stored as writes nothing, so
   * it isn't marked as edited. A mention is settled anew, as a send's is: one of
   * a user who can read the chat no longer becomes text, though the stored text
   * was sent unchanged. Stored text keeps no label, so `<@id>` would become
   * `@id`. A client prefilling a mention sends `<@id|Name>` using the names in
   * `mentions`, which becomes `@Name`.
   *
   * The message is read back once the transaction has ended, and answers as it
   * stands then.
   *
   * An edit announces nothing: the event of a message edited comes with its
   * first listener (#1546).
   */
  async edit(
    actor: Actor | null,
    eventId: string,
    messageId: string,
    dto: EditChatMessageDto,
  ): Promise<ChatMessageDto> {
    const change: MessageChange = { eventId, messageId, userId: requireChatUserId(actor) };
    const access = await requireChatReader(this.db, actor, eventId);
    await requireEditable(this.db, access, change);

    const edit: MessageEdit = { ...change, text: await prepareText(this.db, eventId, dto.body) };
    await this.db.$transaction((tx) => editMessage(tx, actor, edit));

    return this.answer(eventId, messageId);
  }

  /**
   * Deletes a chat message, leaving the placeholder it answers: its author may
   * with the delete-own grant, and a moderator may delete anyone's. Neither
   * needs to post, so it works under a host mute and in a cancelled or archived
   * event. The transaction's steps are {@link removeMessage}'s.
   *
   * A message deleted already answers its placeholder, to someone who may
   * delete it, and nothing is written.
   *
   * A delete of someone else's message, or of one whose author's account is
   * gone, is moderation, and is audited through `ChatMessageRemovedEvent`. It
   * is emitted once the transaction has committed, so a delete that rolls back
   * leaves no audit entry, and before the answer is read, so one that can't be
   * read leaves no gap. Deleting one's own message emits nothing.
   */
  async remove(actor: Actor | null, eventId: string, messageId: string): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
    const userId = requireChatUserId(actor);
    await requireChatReader(this.db, actor, eventId);

    const moderated = await this.db.$transaction((tx) => removeMessage(tx, actor, { eventId, messageId, userId }));

    if (moderated !== null) {
      emitAfterCommit(
        this.eventEmitter,
        this.logger,
        ChatMessageRemovedEvent.eventName,
        new ChatMessageRemovedEvent(moderated.before, moderated.after, initiatedAt),
        `message ${messageId}`,
      );
    }

    return this.answer(eventId, messageId);
  }

  /** The message as it stands now, as every reader of the chat is served it. */
  private async answer(eventId: string, id: string): Promise<ChatMessageDto> {
    const [message] = await toChatMessageDtos(this.db, eventId, [await this.readMessage(id)]);

    return message;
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

/**
 * The text to store, under the locks `lockChatReader` took, for a message
 * prepared before them. Who of the mentioned can read the chat is read again.
 * The event's row is held, so its policy can't change under this read. If they
 * are who the text was rendered for, it is that text. If not, for example a
 * removal, an RSVP or a policy edit came in between, and the text is rendered
 * again for those who read the chat now, so a mention of anyone else is stored
 * as text. Only then is anything parsed while a lock is held. The mentioned
 * users' own rows are not held: one who stops reading the chat after this read
 * is as one who stops after the write, and their mention stays.
 */
async function textUnderLock(
  tx: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  text: PreparedText,
): Promise<string> {
  const readers = await chatReaders(tx, eventId, text.markdown.mentionIds);

  return areSameUsers(readers, text.readers) ? text.stored : storedText(text.markdown, readers);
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
 * 3. {@link textUnderLock} reads again who of the mentioned can read the chat,
 *    and renders the text again if they are not who it was rendered for.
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

  const body = await textUnderLock(tx, eventId, text);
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

/**
 * The text of a message the reader may edit, refusing in this order: 404 when
 * it isn't in this event chat, whether never there or another event's, 403 for
 * anyone but its author, a moderator included, 409 once it is deleted, then
 * whatever `access.edit` refuses (#1545). It locks nothing: run it once on the
 * plain client and again under the locks.
 */
async function requireEditable(
  client: Pick<Prisma.TransactionClient, 'eventChatMessage'>,
  access: ChatReader,
  { eventId, messageId, userId }: MessageChange,
): Promise<string | null> {
  const message = await client.eventChatMessage.findUnique({
    where: { id: messageId, eventId },
    select: { authorId: true, body: true, deletedAt: true },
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

  return message.body;
}

/**
 * Edits a chat message in the edit's own transaction (#1545). In this order:
 *
 * 1. `lockChatReader` holds the event and the caller's attendee row as they
 *    are, and refuses someone who can no longer read the chat.
 * 2. {@link requireEditable} judges the edit again, from the access read under
 *    those locks. It holds no lock on the message, so a moderator's delete can
 *    still come before the write.
 * 3. {@link textUnderLock} settles the text. One equal to the text stored
 *    writes nothing.
 * 4. The message is written, guarded to the author's own and still there. A
 *    delete that came first matches nothing, and refuses the edit. The guard
 *    is in the `where` with no `limit`, so it is checked again after a wait
 *    for that delete.
 *
 * The write alone locks the message's row, and is the last statement, so
 * nothing is parsed or read while that row is held.
 */
async function editMessage(tx: Prisma.TransactionClient, actor: Actor | null, edit: MessageEdit): Promise<void> {
  const { eventId, messageId, text, userId } = edit;

  const access = await lockChatReader(tx, actor, eventId);
  const stored = await requireEditable(tx, access, edit);
  const body = await textUnderLock(tx, eventId, text);

  if (body === stored) {
    return;
  }

  const { count } = await tx.eventChatMessage.updateMany({
    where: { id: messageId, eventId, authorId: userId, deletedAt: null },
    data: { body, editedAt: new Date() },
  });

  if (count === 0) {
    throw chatMessageDeleted();
  }
}

/**
 * Deletes a chat message in the delete's own transaction, and answers the
 * message before and after where it was moderation, whose event is emitted
 * once the transaction has committed, or null where there is none to emit
 * (#1545). In this order:
 *
 * 1. `lockChatReader` holds the event and the caller's attendee row as they
 *    are, and refuses someone who can no longer read the chat.
 * 2. The message must be in this event chat, and the caller a moderator, or
 *    its author with the delete-own grant. A message whose author's account is
 *    gone is nobody's own, so it is a moderator's alone to delete. This comes
 *    before whether it is deleted already, so a caller who may not delete it
 *    is refused either way.
 * 3. The text is erased and the deletion set, guarded to a message still
 *    there, so of two deletes at once one writes. The guard is in the `where`
 *    with no `limit`, so it is checked again after a wait for the other.
 *
 * The write alone locks the message's row, and is the last statement.
 */
async function removeMessage(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  { eventId, messageId, userId }: MessageChange,
): Promise<ModeratedMessage | null> {
  const access = await lockChatReader(tx, actor, eventId);
  const message = await tx.eventChatMessage.findUnique({
    where: { id: messageId, eventId },
    select: REMOVAL_SELECT,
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
    data: { body: null, deletedAt },
  });

  // None written: another delete came first, and its event is the one emitted.
  if (count === 0 || isOwn) {
    return null;
  }

  return { before: message, after: { ...message, deletedAt } };
}
