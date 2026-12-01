import { CursorPaginationMetaDto } from '@bge/shared';
import { ApiProperty, OmitType } from '@nestjs/swagger';
import { ChatMessageDto } from './chat-message.dto';

/**
 * Where a page of an event chat's history stands (#1545). It is the shared
 * keyset page's `hasMore` and `limit`, with no `nextCursor`: the sequence of
 * the page's last message is the cursor, so a client asks the next page with
 * it, `before` it for a page read before a sequence and `after` it for one
 * read after.
 */
export class ChatHistoryPaginationDto extends OmitType(CursorPaginationMetaDto, ['nextCursor'] as const) {
  @ApiProperty({
    description:
      'Whether the event chat holds a further message matching the request beyond this page, in the direction ' +
      'the page was read.',
  })
  declare hasMore: boolean;
}

/**
 * A page of an event chat's history (#1545). The messages come in the order
 * they were read: newest first for a page before a sequence or with no cursor,
 * oldest first for a page after one. A deleted message is in the page, with no
 * text.
 */
export class ChatHistoryDto {
  @ApiProperty({
    type: [ChatMessageDto],
    description:
      'The messages of the page. Newest first when read with `before` or with no cursor, and oldest first when ' +
      'read with `after`.',
  })
  messages!: ChatMessageDto[];

  @ApiProperty({ type: ChatHistoryPaginationDto })
  pagination!: ChatHistoryPaginationDto;
}
