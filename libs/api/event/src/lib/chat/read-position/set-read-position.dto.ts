import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { MAX_CHAT_CURSOR } from '../dto/list-chat-messages.query.dto';

/** `PUT /events/:eventId/chat/read-position` (#1550): how far the caller has read. */
export class SetReadPositionDto {
  @ApiProperty({
    type: 'integer',
    format: 'int32',
    minimum: 0,
    maximum: MAX_CHAT_CURSOR,
    description:
      'The `sequence` of the last chat message the caller has seen. A number past the latest message stops at the ' +
      'latest one, and a number behind the read position changes nothing.',
  })
  // Read as sent: implicit conversion would read '' and false as 0, and true as 1.
  @TransformAsSent()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(0, { message: i18nValidationMessage('validation.min') })
  @Max(MAX_CHAT_CURSOR, { message: i18nValidationMessage('validation.max') })
  sequence!: number;
}
