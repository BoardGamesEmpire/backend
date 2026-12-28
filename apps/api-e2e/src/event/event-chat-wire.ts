import { z } from 'zod';
import type { HttpResponseLike, RequestDescription } from '../support/wire';
import { envelopeFailure } from '../support/wire';

/**
 * Fail-loud parsers for the event chat's answers (#1545), on the pattern
 * `event-wire.ts` sets. They stand apart from it because each object is read
 * strictly: every reader of an event chat is served the same message, so a
 * column that a widened select lets through, or a key that goes missing, fails
 * the parse here rather than reaching the wire unread.
 *
 * The shapes are restated rather than imported from `@bge/event`, since the
 * suite checks the wire contract and not the service's own types.
 */

/** A timestamp as JSON carries it. */
const timestampSchema = z.iso.datetime();

/** A user as an event chat names them: by username, display name and avatar, and nothing else of the account. */
const chatAuthorWireSchema = z
  .strictObject({
    avatarUrl: z.string().nullable(),
    displayName: z.string().nullable(),
    id: z.string().min(1),
    username: z.string().min(1),
  })
  .readonly();

/** The message another one replies to, with no text once it is deleted, nor where the caller may not read it. */
const chatReplyToWireSchema = z
  .strictObject({
    author: chatAuthorWireSchema.nullable(),
    body: z.string().nullable(),
    deletedAt: timestampSchema.nullable(),
    id: z.string().min(1),
    revision: z.int().positive(),
    sequence: z.int().positive(),
  })
  .readonly();

/** A message's occurrence tag, as the occurrence read when the message was sent. */
const chatOccurrenceTagWireSchema = z
  .strictObject({
    id: z.string().min(1).nullable(),
    label: z.string().nullable(),
    removed: z.boolean(),
    startDate: timestampSchema.nullable(),
  })
  .readonly();

/** A user a message's text mentions, by the names to show for them. */
const chatMentionWireSchema = z
  .strictObject({
    displayName: z.string().nullable(),
    userId: z.string().min(1),
    username: z.string().min(1),
  })
  .readonly();

/** One emoji on a message and who reacted with it. An emoji nobody holds any more is not listed (#1548). */
const chatReactionWireSchema = z
  .strictObject({
    emoji: z.string().min(1),
    userIds: z.array(z.string().min(1)).min(1).readonly(),
  })
  .readonly();

/** A chat message as every reader of its event chat is served it. */
const chatMessageWireSchema = z
  .strictObject({
    author: chatAuthorWireSchema.nullable(),
    body: z.string().nullable(),
    clientRequestId: z.string().nullable(),
    createdAt: timestampSchema,
    deletedAt: timestampSchema.nullable(),
    editedAt: timestampSchema.nullable(),
    eventId: z.string().min(1),
    id: z.string().min(1),
    mentions: z.array(chatMentionWireSchema).readonly(),
    occurrence: chatOccurrenceTagWireSchema.nullable(),
    reactions: z.array(chatReactionWireSchema).readonly(),
    replyTo: chatReplyToWireSchema.nullable(),
    revision: z.int().positive(),
    sequence: z.int().positive(),
  })
  .readonly();

export type ChatMessageWire = z.infer<typeof chatMessageWireSchema>;

/** What a send, an edit and a delete answer: a sentence for the person, and the message. */
const chatMessageEnvelopeSchema = z.strictObject({ chatMessage: chatMessageWireSchema, message: z.string().min(1) });

/** A page of history: its messages, and where it stands, with no total and no cursor of its own. */
const chatHistoryEnvelopeSchema = z
  .strictObject({
    messages: z.array(chatMessageWireSchema).readonly(),
    pagination: z.strictObject({ hasMore: z.boolean(), limit: z.int().positive() }).readonly(),
  })
  .readonly();

export type ChatHistoryWire = z.infer<typeof chatHistoryEnvelopeSchema>;

/**
 * Where one attendee stands in an event chat: their read position, their unread
 * count (#1550) and when they muted it (#1551). Served only to that attendee,
 * and strict, like the rest.
 */
export const chatStandingWireSchema = z
  .strictObject({
    chatMutedAt: timestampSchema.nullable(),
    lastReadSequence: z.int().min(0),
    unreadCount: z.int().min(0),
  })
  .readonly();

export type ChatStandingWire = z.infer<typeof chatStandingWireSchema>;

/** What marking as read and the chat mute answer: a sentence for the person, and where they now stand. */
const readPositionEnvelopeSchema = z.strictObject({ chat: chatStandingWireSchema, message: z.string().min(1) });

/** One entry of the caller's event chats: the event, when its latest message was sent, and no text (#1874). */
const chatListEntryWireSchema = z
  .strictObject({
    chat: chatStandingWireSchema,
    event: z
      .strictObject({
        archivedAt: timestampSchema.nullable(),
        cancelledAt: timestampSchema.nullable(),
        id: z.string().min(1),
        image: z.string().nullable(),
        title: z.string(),
      })
      .readonly(),
    lastMessageAt: timestampSchema,
  })
  .readonly();

/** `{ chats: [...], pagination }`: a page of the caller's event chats, and nothing beside it. */
const chatListEnvelopeSchema = z
  .strictObject({
    chats: z.array(chatListEntryWireSchema).readonly(),
    pagination: z
      .strictObject({
        hasMore: z.boolean(),
        limit: z.int().positive(),
        page: z.int().positive(),
        total: z.int().min(0),
        totalPages: z.int().min(0),
      })
      .readonly(),
  })
  .readonly();

export type ChatListWire = z.infer<typeof chatListEnvelopeSchema>;

const fail = envelopeFailure('apps/api-e2e/src/event/event-chat-wire.ts');

/** The chat writes' `{ message, chatMessage }`, and nothing beside it: the message. */
export function chatMessageEnvelope(response: HttpResponseLike, request: RequestDescription): ChatMessageWire {
  const parsed = chatMessageEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data.chatMessage
    : fail(`it is not a 'message' with a 'chatMessage' (${parsed.error.message})`, request, response);
}

/** `GET /api/events/:eventId/chat/messages`: `{ messages: [...], pagination: { hasMore, limit } }`, and nothing beside it. */
export function chatHistoryEnvelope(response: HttpResponseLike, request: RequestDescription): ChatHistoryWire {
  const parsed = chatHistoryEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data
    : fail(`it is not a page of chat messages (${parsed.error.message})`, request, response);
}

/**
 * A host mute that holds: the attendee, when it was set and when it ends, and
 * the attendee as the chat names a user (#1552). Strict, like the rest.
 */
const chatMuteWireSchema = z
  .strictObject({
    attendeeId: z.string().min(1),
    mutedAt: timestampSchema,
    mutedUntil: timestampSchema.nullable(),
    user: chatAuthorWireSchema,
  })
  .readonly();

export type ChatMuteWire = z.infer<typeof chatMuteWireSchema>;

/** What setting a host mute answers: a sentence for the person, and the host mute. */
const chatMuteEnvelopeSchema = z.strictObject({ message: z.string().min(1), mute: chatMuteWireSchema });

/** The list of host mutes: `{ mutes: [...] }`, and nothing beside it. */
const chatMutesEnvelopeSchema = z.strictObject({ mutes: z.array(chatMuteWireSchema).readonly() });

/** What lifting a host mute answers: a sentence, and nothing beside it. */
const chatUnmuteEnvelopeSchema = z.strictObject({ message: z.string().min(1) });

/** `PUT /api/events/:eventId/chat/mutes/:attendeeId`'s `{ message, mute }`: the host mute. */
export function chatMuteEnvelope(response: HttpResponseLike, request: RequestDescription): ChatMuteWire {
  const parsed = chatMuteEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data.mute
    : fail(`it is not a 'message' with a 'mute' (${parsed.error.message})`, request, response);
}

/** `GET /api/events/:eventId/chat/mutes`: the host mutes that hold now. */
export function chatMutesEnvelope(response: HttpResponseLike, request: RequestDescription): readonly ChatMuteWire[] {
  const parsed = chatMutesEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data.mutes
    : fail(`it is not a list of host mutes (${parsed.error.message})`, request, response);
}

/** `DELETE /api/events/:eventId/chat/mutes/:attendeeId`'s `{ message }`, and nothing beside it. */
export function chatUnmuteEnvelope(response: HttpResponseLike, request: RequestDescription): string {
  const parsed = chatUnmuteEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data.message
    : fail(`it is not a 'message' and nothing else (${parsed.error.message})`, request, response);
}

/** `GET /api/event-chats`: a page of the caller's event chats. */
export function chatListEnvelope(response: HttpResponseLike, request: RequestDescription): ChatListWire {
  const parsed = chatListEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data
    : fail(`it is not a page of event chats (${parsed.error.message})`, request, response);
}

/**
 * `{ message, chat }`, and nothing beside it, as marking as read and the chat
 * mute's routes answer: the standing.
 */
export function readPositionEnvelope(response: HttpResponseLike, request: RequestDescription): ChatStandingWire {
  const parsed = readPositionEnvelopeSchema.safeParse(response.body);

  return parsed.success
    ? parsed.data.chat
    : fail(`it is not a 'message' with a 'chat' standing (${parsed.error.message})`, request, response);
}
