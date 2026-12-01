import { i18nValidationMessage } from '@bge/i18n';
import { ClientRequestIdProperty, TransformAsSent } from '@bge/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength, NotContains } from 'class-validator';

/**
 * The most characters a chat message may be sent with (#1545). It bounds what
 * is sent, and so what is parsed: the text stored may be longer, once Markdown
 * a message may not hold is written out as text.
 */
export const MAX_CHAT_MESSAGE_LENGTH = 4_000;

/** The most users one chat message may mention, each counted once (#1545). */
export const MAX_CHAT_MENTIONS = 20;

/**
 * The longest id a chat message may name another record by. Longer than any
 * id the server mints, so a real one always fits.
 */
export const MAX_CHAT_ID_LENGTH = 128;

/**
 * A chat message's text as a request sends it (#1545), for the send and for
 * the edit, which take the same text.
 *
 * It is read as sent: implicit conversion would store the number 5 as the
 * text '5'. It isn't trimmed, since Markdown reads the spaces a line starts
 * with, and it may be blank here: the service refuses a message with nothing
 * to show, blank or reduced to nothing, with one code,
 * `EVENT_CHAT_MESSAGE_EMPTY`. The limit counts characters as class-validator
 * does, an emoji as one. Postgres refuses a null character in text.
 */
export function ChatMessageBodyProperty(): PropertyDecorator {
  return applyDecorators(
    ApiProperty({
      description:
        "The message's text, as Markdown. Bold, italics, strikethrough, links, lists, block quotes, inline code " +
        'and code blocks are kept, and anything else is reduced to its text. `<@userId>` or `<@userId|Label>` ' +
        'mentions a user: one who can read the event chat is stored as `<@userId>`, and any other becomes the ' +
        `text \`@Label\`. At most ${MAX_CHAT_MENTIONS} users may be mentioned, or the answer is 400 ` +
        '`EVENT_CHAT_TOO_MANY_MENTIONS`. A message with nothing left to show answers 400 `EVENT_CHAT_MESSAGE_EMPTY`.',
      maxLength: MAX_CHAT_MESSAGE_LENGTH,
    }),
    TransformAsSent(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    MaxLength(MAX_CHAT_MESSAGE_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/**
 * The validators of an id a chat request names a record by (#1545): a
 * string, not empty, at most {@link MAX_CHAT_ID_LENGTH} characters, and with
 * no null character, which Postgres refuses in text. It carries no
 * `IsOptional`, no `TransformAsSent` and no OpenAPI description, so each
 * request says those for itself.
 */
export function IsChatId(): PropertyDecorator {
  return applyDecorators(
    IsString({ message: i18nValidationMessage('validation.isString') }),
    IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') }),
    MaxLength(MAX_CHAT_ID_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
    NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') }),
  );
}

/**
 * The id of a record a chat message may name, or nothing (#1545). Left out or
 * `null`, the message names none. An empty id is refused, not read as none.
 *
 * It needs no `TransformAsSent`, which would do nothing here. Implicit
 * conversion turns a value into the field's declared type, and a field
 * declared `string | null` gives it none to turn to, so a number arrives as
 * the number it was sent as and `IsString` refuses it. The spec sends one: a
 * field declared `string` alone would need the transform.
 */
function ChatReferenceIdProperty(description: string): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({ type: String, nullable: true, description, minLength: 1, maxLength: MAX_CHAT_ID_LENGTH }),
    IsOptional(),
    IsChatId(),
  );
}

/**
 * `POST /events/:eventId/chat/messages` (#1545): a chat message to send. The
 * author is the caller and the sequence is the server's, so neither is a
 * field: the global pipe refuses any this class doesn't declare.
 */
export class SendChatMessageDto {
  @ChatMessageBodyProperty()
  body!: string;

  @ClientRequestIdProperty('chat message', 'The same key sent to another event chat sends a message there.', {
    payload:
      "The repeat's payload is ignored, and the answer is the message as it stands now, edited or deleted since.",
    permission:
      'The repeat needs only to read the event chat still: it is answered where posting has been refused since, ' +
      'as in a cancelled event or under a host mute, and refused once its author can no longer read the chat.',
    scope: 'author and event chat',
  })
  @NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') })
  clientRequestId?: string | null;

  @ChatReferenceIdProperty(
    'The id of the message this one replies to, which must be in the same event chat, or the answer is 400 ' +
      '`EVENT_CHAT_REPLY_NOT_FOUND`. A deleted message can be replied to.',
  )
  replyToId?: string | null;

  @ChatReferenceIdProperty(
    "The occurrence tag: the id of the occurrence the message is sent from, which must be one of the event's, " +
      'or the answer is 400 `EVENT_CHAT_OCCURRENCE_NOT_FOUND`. It never decides who can read the message.',
  )
  occurrenceId?: string | null;
}
