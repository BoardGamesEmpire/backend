import { ApiProperty } from '@nestjs/swagger';

/**
 * Where one attendee stands in an event chat (#1550): their read position and
 * their unread count. It is served only to that attendee.
 */
export class ChatStandingDto {
  @ApiProperty({
    type: 'integer',
    format: 'int32',
    minimum: 0,
    description:
      'The read position: the `sequence` of the last chat message that counts as read for the caller in this event ' +
      'chat, or 0 for none. It starts at the latest message when they join or are added back, and never moves back.',
  })
  lastReadSequence!: number;

  @ApiProperty({
    type: 'integer',
    format: 'int32',
    minimum: 0,
    description:
      "The unread count: how many chat messages are past the read position, deleted ones and the caller's own left " +
      'out. A message the caller may not read is not counted.',
  })
  unreadCount!: number;
}
