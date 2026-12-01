import { INT32_MAX } from '@bge/game-search';
import { i18nValidationMessage } from '@bge/i18n';
import { CappedCursorPaginationQueryDto, TransformAsSent } from '@bge/shared';
import { ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsChatId, MAX_CHAT_ID_LENGTH } from './send-chat-message.dto';

/**
 * The largest number a chat message's sequence, and so a cursor, can be: the
 * sequence is an int32 column.
 */
export const MAX_CHAT_CURSOR = INT32_MAX;

/** Whole numbers as a query string spells them: digits, and nothing before, after or between them. */
const WHOLE_NUMBER = /^\d+$/;

/**
 * Reads a query parameter as a whole number only if it is spelled as one.
 * Implicit conversion reads a string with `Number()`, which also takes `''` as
 * 0, `' 5'` as 5, `'1e3'` as 1000, `'0x10'` as 16 and `['1']` as 1. A cursor
 * read as another number starts a page where the client did not ask for one:
 * an empty `after` would turn a page of the newest messages into the oldest.
 * Anything else stays as sent, for `@IsInt` to refuse (#1545).
 *
 * `TransformRangeBound` is not used for this: it reads a blank value as
 * absent, and a blank `after` read as absent would change the page's
 * direction without a word.
 */
const TransformWholeNumber = (): PropertyDecorator =>
  Transform(({ obj, key, value }: { key: string; obj: Record<string, unknown>; value: unknown }): unknown => {
    const raw = obj[key];

    return typeof raw === 'number' || (typeof raw === 'string' && WHOLE_NUMBER.test(raw)) ? value : raw;
  });

/**
 * `GET /events/:eventId/chat/messages` (#1545): which page of the event chat to
 * read. The sequence is the cursor, so there is no page number or offset, and
 * the global pipe refuses one. Nor is there the opaque `cursor` of the other
 * keyset lists: `limit` alone is theirs, with the rule they all share.
 */
export class ListChatMessagesQueryDto extends PickType(CappedCursorPaginationQueryDto(), ['limit'] as const) {
  @ApiPropertyOptional({
    type: 'integer',
    format: 'int32',
    minimum: 1,
    maximum: MAX_CHAT_CURSOR,
    description:
      'Reads the messages before this sequence, newest first: the page of messages that came just before the ' +
      'oldest one a client holds. Not with `after`, or the answer is 400 `EVENT_CHAT_CURSOR_CONFLICT`. With ' +
      'neither, the page is the newest messages, newest first.',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_CHAT_CURSOR, { message: i18nValidationMessage('validation.max') })
  @Type(() => Number)
  @TransformWholeNumber()
  before?: number;

  @ApiPropertyOptional({
    type: 'integer',
    format: 'int32',
    minimum: 0,
    maximum: MAX_CHAT_CURSOR,
    description:
      'Reads the messages after this sequence, oldest first: the page of messages that came just after the ' +
      'newest one a client holds. 0 starts at the first message. Not with `before`, or the answer is 400 ' +
      '`EVENT_CHAT_CURSOR_CONFLICT`.',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(0, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_CHAT_CURSOR, { message: i18nValidationMessage('validation.max') })
  @Type(() => Number)
  @TransformWholeNumber()
  after?: number;

  @ApiPropertyOptional({
    maxLength: MAX_CHAT_ID_LENGTH,
    minLength: 1,
    description:
      "Only the messages tagged with this occurrence of the event. An id that isn't one of the event's " +
      'occurrences lists nothing.',
  })
  @IsOptional()
  @TransformAsSent()
  @IsChatId()
  occurrenceId?: string;
}
