import { ApiProperty } from '@nestjs/swagger';
import { ChatStandingDto } from './chat-standing.dto';

/** What `PUT /events/:eventId/chat/read-position` answers (#1550). */
export class ReadPositionResponseDto {
  @ApiProperty({ description: 'A sentence saying what was done, in the language of the request.' })
  message!: string;

  @ApiProperty({ type: ChatStandingDto, description: "The caller's read position and unread count, once written." })
  chat!: ChatStandingDto;
}
