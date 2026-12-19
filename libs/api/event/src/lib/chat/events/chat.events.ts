import { Auditable, MutationEvent } from '@bge/actor-context';
import type { EventChatMessage } from '@bge/database';
import { ResourceType } from '@bge/database';
import { ChatEvents } from '../constants';

/**
 * What a chat message's domain events keep of it: which one, whose, its place,
 * and when it was deleted. Never its text.
 */
export type ChatMessageSnapshot = Readonly<
  Pick<EventChatMessage, 'authorId' | 'deletedAt' | 'eventId' | 'id' | 'sequence'>
>;

/*
 * A send, an edit and a delete announce the message once their transaction has
 * committed, for the live topic to publish it from (#1546). None is audited: a
 * chat's everyday writes aren't moderation, so the audit log keeps only
 * `ChatMessageRemovedEvent`. Who wrote is the actor in CLS.
 *
 * Every event's snapshots are picked by name here, not taken as they are
 * given: a whole row would pass for one, and take the message's text with it.
 */

/** A chat message was sent. A send that wrote nothing, such as a repeat, announces nothing (#1546). */
@Auditable(false)
export class ChatMessageSentEvent extends MutationEvent<EventChatMessage> {
  static readonly eventName = ChatEvents.MessageSent;
  declare readonly before: null;
  declare readonly after: ChatMessageSnapshot;
  readonly subject = ResourceType.EventChatMessage;
  readonly subjectId: string;

  constructor(after: ChatMessageSnapshot, initiatedAt: Date) {
    super(null, snapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A chat message's text was edited (#1546). The snapshots are equal, since a
 * snapshot holds no text.
 */
@Auditable(false)
export class ChatMessageEditedEvent extends MutationEvent<EventChatMessage> {
  static readonly eventName = ChatEvents.MessageEdited;
  declare readonly before: ChatMessageSnapshot;
  declare readonly after: ChatMessageSnapshot;
  readonly subject = ResourceType.EventChatMessage;
  readonly subjectId: string;

  constructor(before: ChatMessageSnapshot, after: ChatMessageSnapshot, initiatedAt: Date) {
    super(snapshotOf(before), snapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

/** A chat message was deleted, by its author or by anyone who may delete it (#1546). */
@Auditable(false)
export class ChatMessageDeletedEvent extends MutationEvent<EventChatMessage> {
  static readonly eventName = ChatEvents.MessageDeleted;
  declare readonly before: ChatMessageSnapshot;
  declare readonly after: ChatMessageSnapshot;
  readonly subject = ResourceType.EventChatMessage;
  readonly subjectId: string;

  constructor(before: ChatMessageSnapshot, after: ChatMessageSnapshot, initiatedAt: Date) {
    super(snapshotOf(before), snapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * Someone other than its author deleted a chat message, or the author's
 * account was already gone (#1545): moderation, so it is audited. An author
 * deleting their own message doesn't emit it. The message keeps its row as a
 * placeholder, so this is an update of `deletedAt`.
 *
 * Who deleted it is the actor of the audit entry, read from CLS when the event
 * is handled. Nobody is told of it.
 */
export class ChatMessageRemovedEvent extends MutationEvent<EventChatMessage> {
  static readonly eventName = ChatEvents.MessageRemoved;
  declare readonly before: ChatMessageSnapshot;
  declare readonly after: ChatMessageSnapshot;
  readonly subject = ResourceType.EventChatMessage;
  readonly subjectId: string;

  constructor(before: ChatMessageSnapshot, after: ChatMessageSnapshot, initiatedAt: Date) {
    super(snapshotOf(before), snapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

function snapshotOf({ id, eventId, authorId, sequence, deletedAt }: ChatMessageSnapshot): ChatMessageSnapshot {
  return { id, eventId, authorId, sequence, deletedAt };
}
