import { ApiProperty } from '@nestjs/swagger';
import { ChatStandingDto } from '../read-position/chat-standing.dto';

/** The event of a listed event chat: what names it, and whether it is cancelled or archived (#1874). */
export class EventChatEventDto {
  @ApiProperty({ description: "The event's id, which the event chat's routes name it by." })
  id!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty({ type: String, nullable: true })
  image!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the event was cancelled, or null if it is not.',
  })
  cancelledAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the event was archived, or null if it is not.',
  })
  archivedAt!: Date | null;
}

/**
 * One event chat the caller takes part in (#1874). It carries no text from the
 * chat: only when its latest message was sent, and where the caller stands.
 */
export class EventChatDto {
  @ApiProperty({ type: EventChatEventDto })
  event!: EventChatEventDto;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description:
      'When the latest chat message was sent. It stands after that message is deleted, and an edit or a reaction ' +
      'does not move it.',
  })
  lastMessageAt!: Date;

  @ApiProperty({ type: ChatStandingDto, description: "The caller's read position, unread count and chat mute." })
  chat!: ChatStandingDto;
}
