import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import type { ChatHistoryWire, ChatListWire, ChatMessageWire, ChatMuteWire, ChatStandingWire } from './event-chat-wire';
import {
  chatHistoryEnvelope,
  chatListEnvelope,
  chatMessageEnvelope,
  chatMuteEnvelope,
  chatMutesEnvelope,
  chatUnmuteEnvelope,
  readPositionEnvelope,
} from './event-chat-wire';
import { attendeesPath, eventPolicyPath, EVENTS_PATH } from './event-request';

/**
 * Request construction shared by the event chat's e2e specs (#1545). Request
 * BUILDING lives here; response PARSING lives in `event-chat-wire.ts`.
 */

/** `/api/events/:eventId/chat/messages`: where an event chat is read and posted in. */
const chatMessagesPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/chat/messages`;

/** `/api/events/:eventId/chat/messages/:messageId`: where one chat message is edited and deleted. */
const chatMessagePath = (eventId: string, messageId: string) => `${chatMessagesPath(eventId)}/${messageId}`;

/** `/api/events/:eventId/chat/messages/:messageId/reactions/:emoji`, the emoji percent-encoded (#1548). */
const chatReactionPath = (eventId: string, messageId: string, emoji: string) =>
  `${chatMessagePath(eventId, messageId)}/reactions/${encodeURIComponent(emoji)}`;

/**
 * A word no other text holds, for a message whose text must be followed: a
 * test that looks for it and finds none can't have missed another spelling.
 * Letters and digits only, so Markdown never rewrites it.
 */
export const freshMarker = (): string => `marker${randomUUID().replaceAll('-', '')}`;

/** `/api/events/:eventId/chat/mutes`: where an event chat's host mutes are listed. */
const chatMutesPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/chat/mutes`;

/** `/api/events/:eventId/chat/mutes/:attendeeId`: where one attendee's host mute is set and lifted (#1552). */
const chatMutePath = (eventId: string, attendeeId: string) => `${chatMutesPath(eventId)}/${attendeeId}`;

/** `/api/events/:eventId/chat/chat-mute`: where the caller mutes an event chat for themselves (#1551). */
const chatOwnMutePath = (eventId: string) => `${EVENTS_PATH}/${eventId}/chat/chat-mute`;

/** `/api/events/:eventId/chat/read-position`: where the caller marks an event chat as read (#1550). */
const chatReadPositionPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/chat/read-position`;

/** `/api/event-chats`: where the caller's own event chats are listed (#1874). */
const EVENT_CHATS_PATH = '/api/event-chats';

/** A page of the caller's event chats to ask for, as its query is sent (#1874). */
export interface ChatListQuery {
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly page?: number;
}

/** A page of history to ask for, as its query is sent. */
export interface ChatHistoryQuery {
  readonly after?: number;
  readonly before?: number;
  readonly limit?: number;
  readonly occurrenceId?: string;
}

/** A message to send: its text alone, or a whole body, as sent, which may be one the route refuses. */
export type ChatSend = Readonly<Record<string, unknown>> | string;

/**
 * The chat's routes, and the event routes its specs arrange with. Each method
 * sends as `caller`, a session or a key, and returns the supertest chain, so
 * callers keep `.expect()`, except the ones that parse a success.
 */
export interface EventChatClient {
  /** `DELETE /api/events/:eventId/chat/messages/:messageId`. */
  delete(caller: Caller, eventId: string, messageId: string): request.Test;

  /** `PATCH /api/events/:eventId/chat/messages/:messageId` with `body` as the new text. */
  edit(caller: Caller, eventId: string, messageId: string, body: string): request.Test;

  /** The message as the edit answers it, failing the test unless the edit answers 200. */
  edited(caller: Caller, eventId: string, messageId: string, body: string): Promise<ChatMessageWire>;

  /** `GET /api/events/:eventId/chat/messages`, with `query` as sent. */
  history(caller: Caller, eventId: string, query?: ChatHistoryQuery): request.Test;

  /** `GET /api/event-chats`, with `query` as sent. */
  listChats(caller: Caller, query?: ChatListQuery): request.Test;

  /** The page of the caller's event chats, failing the test unless the list answers 200. */
  listedChats(caller: Caller, query?: ChatListQuery): Promise<ChatListWire>;

  /**
   * Where the caller stands after marking as read, failing the test unless it
   * answers 200. A `sequence` of 0 writes nothing, so it reads where they stand.
   */
  markedRead(caller: Caller, eventId: string, sequence: number): Promise<ChatStandingWire>;

  /** `PUT /api/events/:eventId/chat/read-position` with `{ sequence }`. */
  markRead(caller: Caller, eventId: string, sequence: number): request.Test;

  /** `PUT /api/events/:eventId/chat/mutes/:attendeeId` with `body` as sent: `{ until }`, or nothing. */
  mute(caller: Caller, eventId: string, attendeeId: string, body?: Record<string, unknown>): request.Test;

  /** `PUT /api/events/:eventId/chat/chat-mute`: the caller's own chat mute, not a host mute. */
  muteChat(caller: Caller, eventId: string): request.Test;

  /** The host mute as the route answers it, failing the test unless it answers 200. */
  muted(caller: Caller, eventId: string, attendeeId: string, body?: Record<string, unknown>): Promise<ChatMuteWire>;

  /** Where the caller stands once they mute the chat, failing the test unless it answers 200. */
  mutedChat(caller: Caller, eventId: string): Promise<ChatStandingWire>;

  /** `GET /api/events/:eventId/chat/mutes`. */
  mutes(caller: Caller, eventId: string): request.Test;

  /** The host mutes that hold, failing the test unless the list answers 200. */
  mutesHolding(caller: Caller, eventId: string): Promise<readonly ChatMuteWire[]>;

  /** The page of history, failing the test unless the read answers 200. */
  page(caller: Caller, eventId: string, query?: ChatHistoryQuery): Promise<ChatHistoryWire>;

  /** `PUT /api/events/:eventId/chat/messages/:messageId/reactions/:emoji`. */
  react(caller: Caller, eventId: string, messageId: string, emoji: string): request.Test;

  /** `DELETE /api/events/:eventId/attendees/:attendeeId`: a host taking an attendee out of the event. */
  removeAttendee(caller: Caller, eventId: string, attendeeId: string): request.Test;

  /** `POST /api/events/:eventId/chat/messages` with `message`. */
  send(caller: Caller, eventId: string, message: ChatSend): request.Test;

  /** The message as the send answers it, failing the test unless the send answers 201. */
  sent(caller: Caller, eventId: string, message: ChatSend): Promise<ChatMessageWire>;

  /** `PATCH /api/events/:eventId/policy` with `patch` as sent: who may read and post in the chat. */
  setPolicy(caller: Caller, eventId: string, patch: Record<string, unknown>): request.Test;

  /** `POST /api/events/:eventId/:action`: the event cancelled, reopened, archived or unarchived. */
  transition(caller: Caller, eventId: string, action: 'archive' | 'cancel' | 'reopen' | 'unarchive'): request.Test;

  /** `DELETE /api/events/:eventId/chat/mutes/:attendeeId`. */
  unmute(caller: Caller, eventId: string, attendeeId: string): request.Test;

  /** `DELETE /api/events/:eventId/chat/chat-mute`. */
  unmuteChat(caller: Caller, eventId: string): request.Test;

  /** The sentence the unmute answers, failing the test unless it answers 200. */
  unmuted(caller: Caller, eventId: string, attendeeId: string): Promise<string>;

  /** Where the caller stands once they unmute the chat, failing the test unless it answers 200. */
  unmutedChat(caller: Caller, eventId: string): Promise<ChatStandingWire>;

  /** `DELETE /api/events/:eventId/chat/messages/:messageId/reactions/:emoji`. */
  unreact(caller: Caller, eventId: string, messageId: string, emoji: string): request.Test;
}

export function createEventChatClient(baseUrl: string): EventChatClient {
  const history = (caller: Caller, eventId: string, query: ChatHistoryQuery = {}) =>
    request(baseUrl)
      .get(chatMessagesPath(eventId))
      .query({ ...query })
      .set(caller.headers);

  const listChats = (caller: Caller, query: ChatListQuery = {}) =>
    request(baseUrl)
      .get(EVENT_CHATS_PATH)
      .query({ ...query })
      .set(caller.headers);

  const send = (caller: Caller, eventId: string, message: ChatSend) =>
    request(baseUrl)
      .post(chatMessagesPath(eventId))
      .set(caller.headers)
      .send(typeof message === 'string' ? { body: message } : message);

  const edit = (caller: Caller, eventId: string, messageId: string, body: string) =>
    request(baseUrl).patch(chatMessagePath(eventId, messageId)).set(caller.headers).send({ body });

  const mute = (caller: Caller, eventId: string, attendeeId: string, body: Record<string, unknown> = {}) =>
    request(baseUrl).put(chatMutePath(eventId, attendeeId)).set(caller.headers).send(body);

  const mutes = (caller: Caller, eventId: string) => request(baseUrl).get(chatMutesPath(eventId)).set(caller.headers);

  const unmute = (caller: Caller, eventId: string, attendeeId: string) =>
    request(baseUrl).delete(chatMutePath(eventId, attendeeId)).set(caller.headers);

  const markRead = (caller: Caller, eventId: string, sequence: number) =>
    request(baseUrl).put(chatReadPositionPath(eventId)).set(caller.headers).send({ sequence });

  const muteChat = (caller: Caller, eventId: string) =>
    request(baseUrl).put(chatOwnMutePath(eventId)).set(caller.headers);

  const unmuteChat = (caller: Caller, eventId: string) =>
    request(baseUrl).delete(chatOwnMutePath(eventId)).set(caller.headers);

  return {
    muteChat,
    mutedChat: async (caller, eventId) =>
      readPositionEnvelope(await muteChat(caller, eventId).expect(200), 'PUT /api/events/:eventId/chat/chat-mute'),
    unmuteChat,
    unmutedChat: async (caller, eventId) =>
      readPositionEnvelope(await unmuteChat(caller, eventId).expect(200), 'DELETE /api/events/:eventId/chat/chat-mute'),
    delete: (caller, eventId, messageId) =>
      request(baseUrl).delete(chatMessagePath(eventId, messageId)).set(caller.headers),
    edit,
    edited: async (caller, eventId, messageId, body) =>
      chatMessageEnvelope(
        await edit(caller, eventId, messageId, body).expect(200),
        'PATCH /api/events/:eventId/chat/messages/:messageId',
      ),
    history,
    listChats,
    listedChats: async (caller, query) =>
      chatListEnvelope(await listChats(caller, query).expect(200), 'GET /api/event-chats'),
    page: async (caller, eventId, query) =>
      chatHistoryEnvelope(await history(caller, eventId, query).expect(200), 'GET /api/events/:eventId/chat/messages'),
    markRead,
    markedRead: async (caller, eventId, sequence) =>
      readPositionEnvelope(
        await markRead(caller, eventId, sequence).expect(200),
        'PUT /api/events/:eventId/chat/read-position',
      ),
    mute,
    muted: async (caller, eventId, attendeeId, body) =>
      chatMuteEnvelope(
        await mute(caller, eventId, attendeeId, body).expect(200),
        'PUT /api/events/:eventId/chat/mutes/:attendeeId',
      ),
    mutes,
    mutesHolding: async (caller, eventId) =>
      chatMutesEnvelope(await mutes(caller, eventId).expect(200), 'GET /api/events/:eventId/chat/mutes'),
    react: (caller, eventId, messageId, emoji) =>
      request(baseUrl)
        .put(chatReactionPath(eventId, messageId, emoji))
        .set(caller.headers),
    removeAttendee: (caller, eventId, attendeeId) =>
      request(baseUrl)
        .delete(`${attendeesPath(eventId)}/${attendeeId}`)
        .set(caller.headers),
    send,
    sent: async (caller, eventId, message) =>
      chatMessageEnvelope(await send(caller, eventId, message).expect(201), 'POST /api/events/:eventId/chat/messages'),
    setPolicy: (caller, eventId, patch) =>
      request(baseUrl).patch(eventPolicyPath(eventId)).set(caller.headers).send(patch),
    unmute,
    unmuted: async (caller, eventId, attendeeId) =>
      chatUnmuteEnvelope(
        await unmute(caller, eventId, attendeeId).expect(200),
        'DELETE /api/events/:eventId/chat/mutes/:attendeeId',
      ),
    unreact: (caller, eventId, messageId, emoji) =>
      request(baseUrl)
        .delete(chatReactionPath(eventId, messageId, emoji))
        .set(caller.headers),
    transition: (caller, eventId, action) =>
      request(baseUrl).post(`${EVENTS_PATH}/${eventId}/${action}`).set(caller.headers).send({}),
  };
}
