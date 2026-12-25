import { ApiProperty } from '@nestjs/swagger';
import { MAX_CHAT_MENTIONS } from './send-chat-message.dto';

/**
 * A user as an event chat names them (#1545): by username, display name and
 * avatar, which show with a user wherever they appear, as an event's attendee
 * list shows them. Nothing else of the account is served.
 */
export class ChatAuthorDto {
  @ApiProperty({ description: "The user's id." })
  id!: string;

  @ApiProperty({ description: "The user's username." })
  username!: string;

  @ApiProperty({ type: String, nullable: true, description: 'The name the user chose to show, or null for none.' })
  displayName!: string | null;

  @ApiProperty({ type: String, nullable: true, description: "The address of the user's avatar, or null for none." })
  avatarUrl!: string | null;
}

/** The chat message another one replies to, as the reply carries it (#1545). */
export class ChatReplyToDto {
  @ApiProperty({ description: "The replied-to message's id." })
  id!: string;

  @ApiProperty({ type: 'integer', format: 'int32', description: "The replied-to message's place in the event chat." })
  sequence!: number;

  @ApiProperty({
    type: 'integer',
    format: 'int32',
    description:
      "The replied-to message's revision, as `revision` on a message. Keep whichever copy of that message has the " +
      'higher one, or the copy that arrived last when they are equal, so a copy of a reply that arrives late never ' +
      'shows text that has since changed or gone.',
  })
  revision!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The replied-to message's text, as Markdown. The users its `<@id>`s name may not be in `mentions`. Null once " +
      'that message is deleted, or where the caller may not read it.',
  })
  body!: string | null;

  @ApiProperty({
    type: ChatAuthorDto,
    nullable: true,
    description:
      'Who wrote the replied-to message, or null once their account is deleted, or where the caller may not read it.',
  })
  author!: ChatAuthorDto | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the replied-to message was deleted, or null while it stands.',
  })
  deletedAt!: Date | null;
}

/**
 * A chat message's occurrence tag (#1543): the occurrence it was sent from, as
 * that occurrence read when the message was sent. It says nothing of who can
 * read the message.
 */
export class ChatOccurrenceTagDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: "The occurrence's id, or null once the occurrence is removed from the event.",
  })
  id!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "The occurrence's label when the message was sent, or null if it had none.",
  })
  label!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the occurrence started, as it read when the message was sent, or null if that was undecided.',
  })
  startDate!: Date | null;

  @ApiProperty({
    description: 'true once the occurrence is removed from the event. Its label and start date are kept.',
  })
  removed!: boolean;
}

/** A user a chat message mentions, by the names to show for them (#1545). */
export class ChatMentionDto {
  @ApiProperty({ description: "The mentioned user's id, as the message's text holds it in `<@id>`." })
  userId!: string;

  @ApiProperty({ description: "The mentioned user's username." })
  username!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The name the mentioned user chose to show, or null for none.',
  })
  displayName!: string | null;
}

/** One emoji on a chat message, and who reacted with it (#1548). */
export class ChatReactionDto {
  @ApiProperty({
    description:
      'The emoji, in the one form the server stores, which may not be the way it was sent: match on what the server ' +
      'returns.',
  })
  emoji!: string;

  @ApiProperty({
    type: [String],
    description:
      "The ids of the users who reacted with it, in the order they did. A user who isn't in the event's attendees " +
      'has no name to show.',
  })
  userIds!: string[];
}

/**
 * A chat message as every reader of its event chat is served it (#1545).
 * Nothing in it depends on who reads it, so one copy serves a page of history
 * and everyone a new message is announced to.
 */
export class ChatMessageDto {
  @ApiProperty({ description: "The message's id." })
  id!: string;

  @ApiProperty({ description: 'The id of the event whose event chat holds the message.' })
  eventId!: string;

  @ApiProperty({
    type: 'integer',
    format: 'int32',
    description:
      "The message's place in its event chat: 1 for the first message, and one more for each after it. " +
      'A deleted message keeps its number.',
  })
  sequence!: number;

  @ApiProperty({
    type: 'integer',
    format: 'int32',
    description:
      'The revision of this copy of the message: 1 as sent, and higher after every edit, reaction change and ' +
      'delete. Keep whichever copy has the higher revision, whatever order copies arrive in. Of two with the same ' +
      'revision, keep the one that arrived last: deleting an account removes its name as the author and its ' +
      'reactions, and removing the occurrence the message was sent from changes its tag, and none of these raises ' +
      'the revision.',
  })
  revision!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The message's text, as Markdown. A mention reads `<@id>`, and `mentions` gives the names to show for it. " +
      'Null once the message is deleted.',
  })
  body!: string | null;

  @ApiProperty({
    type: ChatAuthorDto,
    nullable: true,
    description: 'Who wrote the message, or null once their account is deleted.',
  })
  author!: ChatAuthorDto | null;

  @ApiProperty({
    type: ChatReplyToDto,
    nullable: true,
    description: 'The message this one replies to, or null when it replies to none.',
  })
  replyTo!: ChatReplyToDto | null;

  @ApiProperty({
    type: ChatOccurrenceTagDto,
    nullable: true,
    description: 'The occurrence tag: the occurrence the message was sent from, or null when it was sent from none.',
  })
  occurrence!: ChatOccurrenceTagDto | null;

  @ApiProperty({
    type: [ChatMentionDto],
    description:
      'The users the message mentions, in the order its text first names them, with the names to show for each. ' +
      'A mention is kept only for a user who could read the event chat when it was sent, and a `<@id>` in code ' +
      "mentions nobody. Only the event's attendees are named, those removed since included, and at most " +
      `${MAX_CHAT_MENTIONS} for one message. Empty for a deleted message. A message last changed before the server ` +
      'stored mentions may also list users whose `<@id>` only its code spells, and so more than that, until an edit ' +
      'changes its text.',
  })
  mentions!: ChatMentionDto[];

  @ApiProperty({
    type: [ChatReactionDto],
    description:
      "The message's reactions, one entry for each emoji, in the order each was first reacted with. Empty for a " +
      'deleted message, whose delete erases them.',
  })
  reactions!: ChatReactionDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The key the message was sent with, or null if it was sent with none. Every reader is served it, so the ' +
      'sender can match the message to the one it is waiting on.',
  })
  clientRequestId!: string | null;

  @ApiProperty({ type: String, format: 'date-time', description: 'When the message was sent.' })
  createdAt!: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the message was last edited, or null if it never was.',
  })
  editedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the message was deleted, or null while it stands.',
  })
  deletedAt!: Date | null;
}
