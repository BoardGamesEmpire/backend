import { MutationEvent } from '@bge/actor-context';
import type { EventChatMessage } from '@bge/database';
import { ResourceType } from '@bge/database';
import { ChatEvents } from '../constants';

/** What the audit log keeps of a chat message: which one, whose, and when it was deleted. Never its text. */
export type ChatMessageSnapshot = Readonly<
  Pick<EventChatMessage, 'authorId' | 'deletedAt' | 'eventId' | 'id' | 'sequence'>
>;

/**
 * Someone other than its author deleted a chat message, or the author's
 * account was already gone (#1545): moderation, so it is audited. An author
 * deleting their own message emits nothing. The message keeps its row as a
 * placeholder, so this is an update of `deletedAt`.
 *
 * Who deleted it is the actor of the audit entry, read from CLS when the event
 * is handled. Nobody is told of it.
 *
 * The snapshots are picked by name here, not taken as they are given: a whole
 * row would pass for one, and take the message's text to the audit log.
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
