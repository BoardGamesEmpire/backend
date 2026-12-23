import type { LivePublisher } from '@bge/live';
import { Logger } from '@nestjs/common';
import type { OnEventMetadata } from '@nestjs/event-emitter';
import type { ChatMessageService } from '../chat-message.service';
import { ChatEvents } from '../constants';
import type { ChatMessageDto } from '../dto/chat-message.dto';
import {
  ChatMessageDeletedEvent,
  ChatMessageEditedEvent,
  ChatMessageSentEvent,
  ChatReactionChangedEvent,
} from '../events/chat.events';
import { ChatLiveFrames, eventChatTopic } from './event-chat-live.constants';
import { EventChatLiveListener } from './event-chat-live.listener';

const TEXT = 'the quick brown fox';
const INITIATED = new Date('2026-12-17T12:00:00.000Z');

const SNAPSHOT = { id: 'message-1', eventId: 'event-1', authorId: 'user-1', sequence: 3, deletedAt: null };

const message = { id: 'message-1', eventId: 'event-1', body: TEXT } as unknown as ChatMessageDto;

/** The key `@OnEvent` stores on a method, read back to see which domain event it hears. */
const LISTENS_KEY = 'EVENT_LISTENER_METADATA';

type Handler = 'handleDeleted' | 'handleEdited' | 'handleReactionChanged' | 'handleSent';

describe('EventChatLiveListener (#1546)', () => {
  let publish: jest.Mock;
  let forEveryReader: jest.Mock;
  let warn: jest.SpyInstance;
  let listener: EventChatLiveListener;

  const handle: Record<Handler, () => Promise<void>> = {
    handleSent: () => listener.handleSent(new ChatMessageSentEvent(SNAPSHOT, INITIATED)),
    handleEdited: () => listener.handleEdited(new ChatMessageEditedEvent(SNAPSHOT, SNAPSHOT, INITIATED)),
    handleDeleted: () =>
      listener.handleDeleted(new ChatMessageDeletedEvent(SNAPSHOT, { ...SNAPSHOT, deletedAt: INITIATED }, INITIATED)),
    handleReactionChanged: () => listener.handleReactionChanged(new ChatReactionChangedEvent(SNAPSHOT, INITIATED)),
  };

  const ROWS: [Handler, ChatEvents, ChatLiveFrames][] = [
    ['handleSent', ChatEvents.MessageSent, ChatLiveFrames.MessageCreated],
    ['handleEdited', ChatEvents.MessageEdited, ChatLiveFrames.MessageEdited],
    ['handleDeleted', ChatEvents.MessageDeleted, ChatLiveFrames.MessageDeleted],
    ['handleReactionChanged', ChatEvents.ReactionChanged, ChatLiveFrames.ReactionChanged],
  ];

  beforeEach(() => {
    publish = jest.fn();
    forEveryReader = jest.fn().mockResolvedValue(message);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    listener = new EventChatLiveListener(
      { publish } as unknown as LivePublisher,
      { forEveryReader } as unknown as ChatMessageService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  // The name a client listens for.
  it('names the frame of a reaction change (#1548)', () => {
    expect(ChatLiveFrames.ReactionChanged).toBe('chat:reaction_changed');
  });

  it.each(ROWS)('%s hears %s', (handler, event) => {
    const listens: OnEventMetadata[] = Reflect.getMetadata(LISTENS_KEY, EventChatLiveListener.prototype[handler]);

    expect(listens).toEqual([expect.objectContaining({ event, options: { async: true } })]);
  });

  it.each(ROWS)('%s, on %s, publishes the message as it now is, once, as %s', async (handler, _event, frame) => {
    await handle[handler]();

    expect(forEveryReader).toHaveBeenCalledWith('event-1', 'message-1');
    expect(publish.mock.calls).toEqual([[eventChatTopic('event-1'), frame, message]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(ROWS)('%s publishes nothing for a message that is no longer there', async (handler) => {
    forEveryReader.mockResolvedValue(null);

    await handle[handler]();

    expect(publish).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  // A delete can commit before the send's frame is read. The frame then holds
  // no text, and the delete's own frame follows.
  it('publishes a sent message deleted before it was read as its placeholder', async () => {
    const placeholder = { ...message, body: null, deletedAt: INITIATED, revision: 2 };
    forEveryReader.mockResolvedValue(placeholder);

    await handle.handleSent();

    expect(publish.mock.calls).toEqual([[eventChatTopic('event-1'), ChatLiveFrames.MessageCreated, placeholder]]);
  });

  // The write has committed and been answered, so a frame that can't be sent
  // is a warning and nothing more.
  it.each(ROWS)('%s logs one warning, with no text, when the message cannot be read', async (handler, _e, frame) => {
    forEveryReader.mockRejectedValue(new Error('connection lost'));

    await expect(handle[handler]()).resolves.toBeUndefined();

    expect(publish).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/eventId=event-1 messageId=message-1.*connection lost/)]]);
    expect(warn.mock.calls[0][0]).toContain(frame);
    expect(warn.mock.calls[0][0]).not.toContain(TEXT);
  });

  it.each(ROWS)('%s logs one warning, with no text, when publishing throws', async (handler, _event, frame) => {
    publish.mockImplementation(() => {
      throw new Error('no server');
    });

    await expect(handle[handler]()).resolves.toBeUndefined();

    expect(warn.mock.calls).toEqual([[expect.stringMatching(/eventId=event-1 messageId=message-1.*no server/)]]);
    expect(warn.mock.calls[0][0]).toContain(frame);
    expect(warn.mock.calls[0][0]).not.toContain(TEXT);
  });
});
