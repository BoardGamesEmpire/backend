import { ChatMessageBodyProperty } from './send-chat-message.dto';

/**
 * `PATCH /events/:eventId/chat/messages/:messageId` (#1545): a chat message's
 * new text, under the same limits as a new one's. Nothing else about a message
 * is edited, so the text is the only field: the global pipe refuses any this
 * class doesn't declare.
 */
export class EditChatMessageDto {
  @ChatMessageBodyProperty(
    'A client prefilling a mention sends `<@id|Name>` using the names in `mentions`: the stored text holds only ' +
      '`<@id>`, and an edit that sends it back is saved with the text `@id` in its place if that user can no ' +
      'longer read the event chat.',
  )
  body!: string;
}
