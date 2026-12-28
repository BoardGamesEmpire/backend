import { Auditable, MutationEvent } from '@bge/actor-context';
import type { EventChatMessage } from '@bge/database';
import { ResourceType } from '@bge/database';
import { Reflector } from '@nestjs/core';
import { ChatEvents } from '../constants';
import {
  ChatHostMutedEvent,
  ChatHostUnmutedEvent,
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageRemovedEvent,
  ChatMessageSentEvent,
  ChatReactionChangedEvent,
} from './chat.events';

const TEXT = 'the quick brown fox';
const DELETED = new Date('2026-11-26T12:10:00.000Z');
const INITIATED = new Date('2026-11-26T12:09:59.000Z');

/** A whole row, text and all: assignable wherever the snapshot's fields are asked for. */
const message: EventChatMessage = {
  id: 'message-1',
  eventId: 'event-1',
  authorId: 'user-2',
  sequence: 7,
  revision: 2,
  body: TEXT,
  mentionedUserIds: ['user-3'],
  notifyConsideredUserIds: ['user-3'],
  replyToId: null,
  occurrenceId: null,
  occurrenceTagged: true,
  occurrenceLabel: TEXT,
  occurrenceStartDate: null,
  clientRequestId: 'key-1',
  editedAt: null,
  deletedAt: null,
  createdAt: INITIATED,
  updatedAt: INITIATED,
};

const removed = () => new ChatMessageRemovedEvent(message, { ...message, deletedAt: DELETED }, INITIATED);

describe('ChatMessageRemovedEvent (#1545)', () => {
  it('is an update of the message, under its own name, audited as every MutationEvent is', () => {
    const event = removed();

    expect(ChatMessageRemovedEvent.eventName).toBe(ChatEvents.MessageRemoved);
    expect(ChatEvents.MessageRemoved).toBe('event.chat.message_removed');
    expect(event).toBeInstanceOf(MutationEvent);
    expect(event.action).toBe('update');
    expect(event.subject).toBe(ResourceType.EventChatMessage);
    expect(event.subjectId).toBe('message-1');
    expect(event.initiatedAt).toBe(INITIATED);
    expect(new Reflector().get(Auditable, ChatMessageRemovedEvent)).not.toBe(false);
  });

  // TypeScript takes a whole row for the snapshot, so the event itself picks
  // the fields: the audit log keeps before and after as they are given.
  it('keeps only the ids, the sequence and the deletion of a whole row it is given', () => {
    const event = removed();
    const ids = { id: 'message-1', eventId: 'event-1', authorId: 'user-2', sequence: 7 };

    expect(event.before).toStrictEqual({ ...ids, deletedAt: null });
    expect(event.after).toStrictEqual({ ...ids, deletedAt: DELETED });
    expect(Object.keys(event).sort()).toEqual(['after', 'before', 'initiatedAt', 'occurredAt', 'subject', 'subjectId']);
    expect(JSON.stringify(event)).not.toContain(TEXT);
  });
});

// What a live topic publishes from (#1546). The audit log keeps only a
// moderator's removal, so none of these is audited.
describe.each([
  ['ChatMessageSentEvent', ChatMessageSentEvent, 'event.chat.message_sent', 'create'],
  ['ChatMessageEditedEvent', ChatMessageEditedEvent, 'event.chat.message_edited', 'update'],
  ['ChatMessageDeletedEvent', ChatMessageDeletedEvent, 'event.chat.message_deleted', 'update'],
] as const)('%s (#1546)', (_name, Event, eventName, action) => {
  const ids = { id: 'message-1', eventId: 'event-1', authorId: 'user-2', sequence: 7 };
  const deleted = { ...message, deletedAt: DELETED };

  const build = () =>
    Event === ChatMessageSentEvent
      ? new ChatMessageSentEvent(message, INITIATED)
      : new (Event as typeof ChatMessageEditedEvent)(message, deleted, INITIATED);

  it('is a mutation of the message, under its own name, and not audited', () => {
    const event = build();

    expect(Event.eventName).toBe(eventName);
    expect(event).toBeInstanceOf(MutationEvent);
    expect(event.action).toBe(action);
    expect(event.subject).toBe(ResourceType.EventChatMessage);
    expect(event.subjectId).toBe('message-1');
    expect(event.initiatedAt).toBe(INITIATED);
    expect(new Reflector().get(Auditable, Event)).toBe(false);
  });

  it('keeps only the ids, the sequence and the deletion of a whole row it is given', () => {
    const event = build();

    expect(event.after).toStrictEqual({ ...ids, deletedAt: Event === ChatMessageSentEvent ? null : DELETED });
    expect(event.before).toStrictEqual(Event === ChatMessageSentEvent ? null : { ...ids, deletedAt: null });
    expect(JSON.stringify(event)).not.toContain(TEXT);
  });
});

// What a live topic publishes a reaction change from. It names the message and
// nothing of the reaction, and is not audited (#1548).
describe('ChatReactionChangedEvent (#1548)', () => {
  const ids = { id: 'message-1', eventId: 'event-1', authorId: 'user-2', sequence: 7, deletedAt: null };

  it('is an update of the message, under its own name, and not audited', () => {
    const event = new ChatReactionChangedEvent(message, INITIATED);

    expect(ChatReactionChangedEvent.eventName).toBe(ChatEvents.ReactionChanged);
    expect(ChatEvents.ReactionChanged).toBe('event.chat.reaction_changed');
    expect(event).toBeInstanceOf(MutationEvent);
    expect(event.action).toBe('update');
    expect(event.subject).toBe(ResourceType.EventChatMessage);
    expect(event.subjectId).toBe('message-1');
    expect(event.initiatedAt).toBe(INITIATED);
    expect(new Reflector().get(Auditable, ChatReactionChangedEvent)).toBe(false);
  });

  it('keeps only the ids, the sequence and the deletion of a whole row it is given, before and after', () => {
    const event = new ChatReactionChangedEvent(message, INITIATED);

    expect(event.before).toStrictEqual(ids);
    expect(event.after).toStrictEqual(ids);
    expect(JSON.stringify(event)).not.toContain(TEXT);
  });
});

// A host mute is moderation, so both of its events are audited, unlike the
// everyday writes above (#1552).
describe.each([
  ['ChatHostMutedEvent', ChatHostMutedEvent, 'event.chat.host_muted'],
  ['ChatHostUnmutedEvent', ChatHostUnmutedEvent, 'event.chat.host_unmuted'],
] as const)('%s (#1552)', (_name, Event, eventName) => {
  const MUTED_AT = new Date('2026-12-17T12:00:00.000Z');
  const MUTED_UNTIL = new Date('2026-12-18T12:00:00.000Z');
  const ids = { id: 'attendee-1', eventId: 'event-1', userId: 'user-2' };
  const none = { ...ids, hostMutedAt: null, hostMutedUntil: null };
  const muted = { ...ids, hostMutedAt: MUTED_AT, hostMutedUntil: MUTED_UNTIL };

  const build = () =>
    Event === ChatHostMutedEvent ? new Event(none, muted, INITIATED) : new Event(muted, none, INITIATED);

  it("is an update of the attendee's host mute, under its own name, audited as every MutationEvent is", () => {
    const event = build();

    expect(Event.eventName).toBe(eventName);
    expect(event).toBeInstanceOf(MutationEvent);
    expect(event.action).toBe('update');
    expect(event.subject).toBe(ResourceType.EventAttendee);
    expect(event.subjectId).toBe('attendee-1');
    expect(event.initiatedAt).toBe(INITIATED);
    expect(new Reflector().get(Auditable, Event)).not.toBe(false);
  });

  // The snapshots are picked by name, so a whole attendee row handed in, which
  // TypeScript allows, doesn't carry its notes or guest name into the log.
  it('keeps only the ids and the host mute of a whole row it is given', () => {
    const row = { ...muted, notes: TEXT, guestName: TEXT, status: 'Attending' };
    const bare = { ...none, notes: TEXT };
    const event =
      Event === ChatHostMutedEvent
        ? new ChatHostMutedEvent(bare, row, INITIATED)
        : new ChatHostUnmutedEvent(row, bare, INITIATED);

    expect(event.before).toStrictEqual(Event === ChatHostMutedEvent ? none : muted);
    expect(event.after).toStrictEqual(Event === ChatHostMutedEvent ? muted : none);
    expect(JSON.stringify(event)).not.toContain(TEXT);
  });
});
