import { Auditable, MutationEvent } from '@bge/actor-context';
import type { EventAttendee, EventChatMessage, EventChatState } from '@bge/database';
import { ResourceType } from '@bge/database';
import { ChatEvents } from '../constants';

/**
 * What a chat message's domain events keep of it: which one, whose, its place,
 * and when it was deleted. Never its text.
 */
export type ChatMessageSnapshot = Readonly<
  Pick<EventChatMessage, 'authorId' | 'deletedAt' | 'eventId' | 'id' | 'sequence'>
>;

/**
 * What a host mute's domain events keep of it: which attendee, on which event
 * and for which user, and the host mute as it stood. Nothing of the attendee's
 * notes or of what they wrote in the chat.
 */
export type ChatHostMuteSnapshot = Readonly<
  Pick<EventAttendee, 'eventId' | 'id'> & Pick<EventChatState, 'hostMutedAt' | 'hostMutedUntil'> & { userId: string }
>;

/*
 * A send, an edit, a delete and a reaction change announce the message once
 * their transaction has committed, for the live topic to publish it from
 * (#1546). None is audited: a chat's everyday writes aren't moderation, so the audit log keeps only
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
 * A reaction was added to a chat message or removed from it (#1548). It keeps
 * nothing of the reaction, neither the emoji nor who reacted, so the snapshots
 * are equal.
 */
@Auditable(false)
export class ChatReactionChangedEvent extends MutationEvent<EventChatMessage> {
  static readonly eventName = ChatEvents.ReactionChanged;
  declare readonly before: ChatMessageSnapshot;
  declare readonly after: ChatMessageSnapshot;
  readonly subject = ResourceType.EventChatMessage;
  readonly subjectId: string;

  constructor(message: ChatMessageSnapshot, initiatedAt: Date) {
    super(snapshotOf(message), snapshotOf(message), initiatedAt);
    this.subjectId = message.id;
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

/*
 * A host mute and its lifting are moderation, so both are audited (#1552). Who
 * acted is the actor of the audit entry, read from CLS when the event is
 * handled. Each is an update of the attendee's host mute, which a host mute that
 * wasn't there reads as none: both columns null. Each is announced once its
 * transaction has committed, for the live topic to re-check the attendee from
 * (#1552).
 */

/** An attendee was put under a host mute, or its end was changed (#1552). */
export class ChatHostMutedEvent extends MutationEvent<ChatHostMuteSnapshot> {
  static readonly eventName = ChatEvents.HostMuted;
  declare readonly before: ChatHostMuteSnapshot;
  declare readonly after: ChatHostMuteSnapshot;
  readonly subject = ResourceType.EventAttendee;
  readonly subjectId: string;

  constructor(before: ChatHostMuteSnapshot, after: ChatHostMuteSnapshot, initiatedAt: Date) {
    super(muteSnapshotOf(before), muteSnapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

/** An attendee's host mute was lifted (#1552). */
export class ChatHostUnmutedEvent extends MutationEvent<ChatHostMuteSnapshot> {
  static readonly eventName = ChatEvents.HostUnmuted;
  declare readonly before: ChatHostMuteSnapshot;
  declare readonly after: ChatHostMuteSnapshot;
  readonly subject = ResourceType.EventAttendee;
  readonly subjectId: string;

  constructor(before: ChatHostMuteSnapshot, after: ChatHostMuteSnapshot, initiatedAt: Date) {
    super(muteSnapshotOf(before), muteSnapshotOf(after), initiatedAt);
    this.subjectId = after.id;
  }
}

function muteSnapshotOf({
  id,
  eventId,
  userId,
  hostMutedAt,
  hostMutedUntil,
}: ChatHostMuteSnapshot): ChatHostMuteSnapshot {
  return { id, eventId, userId, hostMutedAt, hostMutedUntil };
}

function snapshotOf({ id, eventId, authorId, sequence, deletedAt }: ChatMessageSnapshot): ChatMessageSnapshot {
  return { id, eventId, authorId, sequence, deletedAt };
}
