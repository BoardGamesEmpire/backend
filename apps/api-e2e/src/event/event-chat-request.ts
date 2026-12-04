import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import type { ChatHistoryWire, ChatMessageWire } from './event-chat-wire';
import { chatHistoryEnvelope, chatMessageEnvelope } from './event-chat-wire';
import { attendeesPath, eventPolicyPath, EVENTS_PATH } from './event-request';

/**
 * Request construction shared by the event chat's e2e specs (#1545). Request
 * BUILDING lives here; response PARSING lives in `event-chat-wire.ts`.
 */

/** `/api/events/:eventId/chat/messages`: where an event chat is read and posted in. */
const chatMessagesPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/chat/messages`;

/** `/api/events/:eventId/chat/messages/:messageId`: where one chat message is edited and deleted. */
const chatMessagePath = (eventId: string, messageId: string) => `${chatMessagesPath(eventId)}/${messageId}`;

/**
 * A word no other text holds, for a message whose text must be followed: a
 * test that looks for it and finds none can't have missed another spelling.
 * Letters and digits only, so Markdown never rewrites it.
 */
export const freshMarker = (): string => `marker${randomUUID().replaceAll('-', '')}`;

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
 * callers keep `.expect()`, except the three that parse a success.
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

  /** The page of history, failing the test unless the read answers 200. */
  page(caller: Caller, eventId: string, query?: ChatHistoryQuery): Promise<ChatHistoryWire>;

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
}

export function createEventChatClient(baseUrl: string): EventChatClient {
  const history = (caller: Caller, eventId: string, query: ChatHistoryQuery = {}) =>
    request(baseUrl)
      .get(chatMessagesPath(eventId))
      .query({ ...query })
      .set(caller.headers);

  const send = (caller: Caller, eventId: string, message: ChatSend) =>
    request(baseUrl)
      .post(chatMessagesPath(eventId))
      .set(caller.headers)
      .send(typeof message === 'string' ? { body: message } : message);

  const edit = (caller: Caller, eventId: string, messageId: string, body: string) =>
    request(baseUrl).patch(chatMessagePath(eventId, messageId)).set(caller.headers).send({ body });

  return {
    delete: (caller, eventId, messageId) =>
      request(baseUrl).delete(chatMessagePath(eventId, messageId)).set(caller.headers),
    edit,
    edited: async (caller, eventId, messageId, body) =>
      chatMessageEnvelope(
        await edit(caller, eventId, messageId, body).expect(200),
        'PATCH /api/events/:eventId/chat/messages/:messageId',
      ),
    history,
    page: async (caller, eventId, query) =>
      chatHistoryEnvelope(await history(caller, eventId, query).expect(200), 'GET /api/events/:eventId/chat/messages'),
    removeAttendee: (caller, eventId, attendeeId) =>
      request(baseUrl)
        .delete(`${attendeesPath(eventId)}/${attendeeId}`)
        .set(caller.headers),
    send,
    sent: async (caller, eventId, message) =>
      chatMessageEnvelope(await send(caller, eventId, message).expect(201), 'POST /api/events/:eventId/chat/messages'),
    setPolicy: (caller, eventId, patch) =>
      request(baseUrl).patch(eventPolicyPath(eventId)).set(caller.headers).send(patch),
    transition: (caller, eventId, action) =>
      request(baseUrl).post(`${EVENTS_PATH}/${eventId}/${action}`).set(caller.headers).send({}),
  };
}
