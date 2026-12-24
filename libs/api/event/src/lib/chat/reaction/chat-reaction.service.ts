import type { Actor } from '@bge/actor-context';
import { emitAfterCommit } from '@bge/actor-context';
import { Action, DatabaseService, Prisma, ResourceType } from '@bge/database';
import { ScopeComposer } from '@bge/permissions';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { lockChatReader } from '../chat-lock';
import { ChatMessageService, SNAPSHOT_SELECT } from '../chat-message.service';
import {
  assertMayPost,
  chatMessageDeleted,
  chatMessageNotFound,
  chatReactionInvalid,
  chatTooManyReactions,
  requireChatReader,
  requireChatUserId,
} from '../chat-refusals';
import type { ChatMessageDto } from '../dto/chat-message.dto';
import type { ChatMessageSnapshot } from '../events/chat.events';
import { ChatReactionChangedEvent } from '../events/chat.events';
import { canonicalEmoji } from './chat-emoji';

/** The most different emoji one chat message holds, however many people react with each (#1548). */
export const MAX_DISTINCT_REACTIONS = 20;

/** One user's reaction with one emoji, in its stored form, to one message of an event chat. */
interface Reaction {
  readonly emoji: string;
  readonly eventId: string;
  readonly messageId: string;
  readonly userId: string;
}

/** What a reaction is judged by, read once the message's row is held. It reads none of the text. */
const LOCKED_SELECT = {
  ...SNAPSHOT_SELECT,
  reactions: { select: { emoji: true, userId: true } },
} as const satisfies Prisma.EventChatMessageSelect;

type LockedMessage = Prisma.EventChatMessageGetPayload<{ select: typeof LOCKED_SELECT }>;

/**
 * The reactions of an event chat's messages (#1548). Adding and removing one
 * ask the caller's access to the chat and the message within their ability
 * first, and judge the change again in their own transaction, under the locks
 * `lockChatReader` takes and then the message's own row. That row is the last
 * one locked, as in an edit and a delete, so two reactions to one message take
 * turns, and so do a reaction and the message's delete.
 *
 * A change raises the message's `revision` and announces it once committed,
 * for the chat's live topic. Asking for what is already so writes nothing,
 * announces nothing, and answers the message as it stands.
 *
 * Nothing here logs or emits an emoji or a message's text.
 */
@Injectable()
export class ChatReactionService {
  private readonly logger = new Logger(ChatReactionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly scopeComposer: ScopeComposer,
    private readonly messages: ChatMessageService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Adds the caller's reaction, and answers the message as every reader of the
   * chat is served it. Adding needs what a send needs, so it is refused where
   * the chat is read-only, under a host mute, or where the caller may not post.
   * `emoji` is as the path gave it, decoded.
   *
   * A reaction the caller holds already is answered before the post is judged,
   * so it needs reading only: a client that lost the first answer isn't refused
   * for a cancel or a host mute that came since (ADR 0002).
   */
  async add(actor: Actor | null, eventId: string, messageId: string, emoji: string): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
    const stored = requireEmoji(emoji);
    const userId = requireChatUserId(actor);
    const access = await requireChatReader(this.db, actor, eventId);
    await this.requireReadableMessage(eventId, messageId);

    const reaction: Reaction = { eventId, messageId, userId, emoji: stored };

    if (await this.isHeld(reaction)) {
      return this.messages.answer(eventId, messageId);
    }

    assertMayPost(access.post);
    const changed = await this.db.$transaction((tx) => addReaction(tx, actor, reaction));

    return this.answer(reaction, changed, initiatedAt);
  }

  /**
   * Removes the caller's own reaction, and answers the message. Taking one back
   * needs no right to post, so it works under a host mute and in a cancelled or
   * archived event.
   */
  async remove(actor: Actor | null, eventId: string, messageId: string, emoji: string): Promise<ChatMessageDto> {
    const initiatedAt = new Date();
    const stored = requireEmoji(emoji);
    const userId = requireChatUserId(actor);
    await requireChatReader(this.db, actor, eventId);
    await this.requireReadableMessage(eventId, messageId);

    const reaction: Reaction = { eventId, messageId, userId, emoji: stored };
    const changed = await this.db.$transaction((tx) => removeReaction(tx, actor, reaction));

    return this.answer(reaction, changed, initiatedAt);
  }

  /**
   * Refuses 404 a message the caller's ability doesn't read, as one that isn't
   * in the chat, whether never there or another event's.
   */
  private async requireReadableMessage(eventId: string, id: string): Promise<void> {
    const message = await this.db.eventChatMessage.findFirst({
      where: this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, { id, eventId }),
      select: { id: true },
    });

    if (message === null) {
      throw chatMessageNotFound();
    }
  }

  /** Whether the reaction is stored already. */
  private async isHeld({ emoji, messageId, userId }: Reaction): Promise<boolean> {
    const held = await this.db.eventChatReaction.findUnique({
      where: { messageId_userId_emoji: { messageId, userId, emoji } },
      select: { id: true },
    });

    return held !== null;
  }

  /** Announces a change that has committed (#245), and answers the message as it now stands. */
  private answer(
    { eventId, messageId }: Reaction,
    changed: ChatMessageSnapshot | null,
    initiatedAt: Date,
  ): Promise<ChatMessageDto> {
    if (changed !== null) {
      emitAfterCommit(
        this.eventEmitter,
        this.logger,
        ChatReactionChangedEvent.eventName,
        new ChatReactionChangedEvent(changed, initiatedAt),
        `message ${messageId}`,
      );
    }

    return this.messages.answer(eventId, messageId);
  }
}

/** The stored form of the emoji a request names, refusing anything that isn't one emoji. */
function requireEmoji(raw: string): string {
  const emoji = canonicalEmoji(raw);

  if (emoji === null) {
    throw chatReactionInvalid();
  }

  return emoji;
}

/**
 * Holds the message's row until the transaction ends, and only then reads it,
 * so no other reaction to it and no delete of it can land in between. The lock
 * leaves the row's key alone, so a reply to the message doesn't wait on it.
 */
async function lockMessage(tx: Prisma.TransactionClient, { eventId, messageId }: Reaction): Promise<LockedMessage> {
  const locked = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM event_chat_messages WHERE id = ${messageId} AND event_id = ${eventId} FOR NO KEY UPDATE`,
  );

  if (locked.length === 0) {
    throw chatMessageNotFound();
  }

  return tx.eventChatMessage.findUniqueOrThrow({ where: { id: messageId }, select: LOCKED_SELECT });
}

/**
 * Adds a reaction in its own transaction, the post judged again from the access
 * read under the locks. Answers the message's snapshot, or null when the caller
 * holds the reaction already, which is looked at before the post is judged: the
 * same request sent twice may have committed since the look before this one,
 * and been followed by a cancel or a host mute. A deleted message takes none. A message holding
 * {@link MAX_DISTINCT_REACTIONS} different emoji takes no new one, though anyone
 * may still join one of those.
 */
async function addReaction(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  reaction: Reaction,
): Promise<ChatMessageSnapshot | null> {
  const { emoji, messageId, userId } = reaction;

  const access = await lockChatReader(tx, actor, reaction.eventId);
  const message = await lockMessage(tx, reaction);

  if (message.reactions.some((held) => held.userId === userId && held.emoji === emoji)) {
    return null;
  }

  assertMayPost(access.post);

  if (message.deletedAt !== null) {
    throw chatMessageDeleted();
  }

  const distinct = new Set(message.reactions.map((held) => held.emoji));

  if (!distinct.has(emoji) && distinct.size >= MAX_DISTINCT_REACTIONS) {
    throw chatTooManyReactions(MAX_DISTINCT_REACTIONS);
  }

  await tx.eventChatReaction.create({ data: { messageId, userId, emoji }, select: { id: true } });
  await raiseRevision(tx, messageId);

  return message;
}

/**
 * Removes the caller's own reaction in its own transaction. Answers the
 * message's snapshot, or null when they held none, a deleted message included,
 * whose reactions its delete erased.
 */
async function removeReaction(
  tx: Prisma.TransactionClient,
  actor: Actor | null,
  reaction: Reaction,
): Promise<ChatMessageSnapshot | null> {
  const { emoji, messageId, userId } = reaction;

  await lockChatReader(tx, actor, reaction.eventId);
  const message = await lockMessage(tx, reaction);
  const { count } = await tx.eventChatReaction.deleteMany({ where: { messageId, userId, emoji } });

  if (count === 0) {
    return null;
  }

  await raiseRevision(tx, messageId);

  return message;
}

/** Raises the message's revision, so a client keeps this copy of it over an older one (#1546). */
async function raiseRevision(tx: Prisma.TransactionClient, messageId: string): Promise<void> {
  await tx.eventChatMessage.update({
    where: { id: messageId },
    data: { revision: { increment: 1 } },
    select: { id: true },
  });
}
