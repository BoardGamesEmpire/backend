import { ApiProperty } from '@nestjs/swagger';
import { ChatAuthorDto } from '../../dto/chat-message.dto';

/** An attendee under a host mute that holds now (#1552). */
export class ChatMuteDto {
  @ApiProperty({ description: "The attendee's id, which the host mute's routes name them by." })
  attendeeId!: string;

  @ApiProperty({ type: String, format: 'date-time', description: 'When the host mute was set.' })
  mutedAt!: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the host mute ends, or null while it holds until it is lifted.',
  })
  mutedUntil!: Date | null;

  @ApiProperty({ type: ChatAuthorDto, description: 'The attendee, as the event chat names a user.' })
  user!: ChatAuthorDto;
}

/** What the list of host mutes answers (#1552). */
export class ChatMutesDto {
  @ApiProperty({
    type: [ChatMuteDto],
    description:
      'The host mutes that hold now, newest first. One that has ended, one on an attendee a host has removed and ' +
      'one on an attendee whose event role now holds the grant to delete any chat message are left out: ' +
      'lifting a host mute from someone who moderates answers 409, so the list offers only what can be lifted. ' +
      'It is not paged: an event’s attendees bound it.',
  })
  mutes!: ChatMuteDto[];
}

/** What setting a host mute answers: a sentence for the person to read, and the host mute (#1552). */
export class ChatMuteResponseDto {
  @ApiProperty({ description: 'A sentence saying what was done, in the language of the request.' })
  message!: string;

  @ApiProperty({ type: ChatMuteDto, description: 'The host mute as it stands once the request is done.' })
  mute!: ChatMuteDto;
}

/** What lifting a host mute answers (#1552). */
export class ChatUnmuteResponseDto {
  @ApiProperty({ description: 'A sentence saying what was done, in the language of the request.' })
  message!: string;
}
