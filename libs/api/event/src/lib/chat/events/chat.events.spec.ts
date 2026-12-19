import { Auditable, MutationEvent } from '@bge/actor-context';
import type { EventChatMessage } from '@bge/database';
import { ResourceType } from '@bge/database';
import { Reflector } from '@nestjs/core';
import { ChatEvents } from '../constants';
import {
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageRemovedEvent,
  ChatMessageSentEvent,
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
