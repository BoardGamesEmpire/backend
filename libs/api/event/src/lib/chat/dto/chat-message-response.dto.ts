import { ApiProperty } from '@nestjs/swagger';
import { ChatMessageDto } from './chat-message.dto';

/**
 * What a chat message's send, edit and delete, and a reaction's adding and
 * removal, answer (#1545, #1548): a sentence for the person to read, in their
 * language, and the message as every reader of the event chat is served it.
 */
export class ChatMessageResponseDto {
  @ApiProperty({ description: 'A sentence saying what was done, in the language of the request.' })
  message!: string;

  @ApiProperty({
    type: ChatMessageDto,
    description:
      'The message as it stands once the request is done. A delete answers the placeholder: the message with ' +
      'no text, and the time it was deleted.',
  })
  chatMessage!: ChatMessageDto;
}
