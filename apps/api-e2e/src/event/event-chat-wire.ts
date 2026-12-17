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
