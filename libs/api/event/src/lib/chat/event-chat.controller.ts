import { AuditContextService } from '@bge/actor-context';
import { ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { assertListScopeComposed } from '@bge/shared';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { CHAT_ACCESS_LEVELS_DESCRIPTION } from './chat-access-levels';
import { ChatMessageService } from './chat-message.service';
import { ChatHistoryDto } from './dto/chat-history.dto';
import { ChatMessageResponseDto } from './dto/chat-message-response.dto';
import { EditChatMessageDto } from './dto/edit-chat-message.dto';
import { ListChatMessagesQueryDto } from './dto/list-chat-messages.query.dto';
import { MAX_CHAT_MENTIONS, MAX_CHAT_MESSAGE_LENGTH, SendChatMessageDto } from './dto/send-chat-message.dto';

/** The 403 every route answers an actor who takes part in no event chat. */
const USER_REQUIRED =
  'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED)';

/** The 404 every route answers a caller with no event chat to find. */
const CHAT_NOT_FOUND =
  'No such event, or the caller is not an attendee of it, or was removed from it (code EVENT_CHAT_NOT_FOUND)';

/** The 404s of a route that names a message. */
const CHAT_OR_MESSAGE_NOT_FOUND = `${CHAT_NOT_FOUND}; or the message is not in this chat (code EVENT_CHAT_MESSAGE_NOT_FOUND)`;

/** The 400s of a message's text, as a send and an edit both answer them. */
const TEXT_REFUSED =
  'nothing that can be shown once the text is sanitized, or text that can’t be stored (code ' +
  `EVENT_CHAT_MESSAGE_EMPTY); more than ${MAX_CHAT_MENTIONS} users mentioned (code EVENT_CHAT_TOO_MANY_MENTIONS, ` +
  'with `max`)';

/**
 * The event chat's messages (#1545).
 *
 * No route carries `PoliciesGuard` or a policy, and none may: `chatAccess` decides who
 * takes part, inside the service, and a route-level check could only refuse, with an
 * uncoded 403, someone it would admit or refuse with its own code (ADR 0009). The history
 * read asks the request's ability as well, inside the service. `@ApiBearerAuth` alone is
 * documented: an API key is no user signed in as themself, and `chatAccess` refuses it.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/chat/messages')
export class EventChatController {
  constructor(
    private readonly chatMessages: ChatMessageService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: "Read an event chat's messages",
    description:
      'A page of the event chat, for an attendee who may read it. The page is cut by sequence, the message’s ' +
      'place in the chat, and never by page number: `before` reads the messages below a sequence, newest first, ' +
      '`after` the messages above it, oldest first, and neither reads the newest, newest first. Both together ' +
      'answer 400 `EVENT_CHAT_CURSOR_CONFLICT`. `pagination` carries `hasMore` and `limit`, and no total. A ' +
      'deleted message is in the page, with no text. An edit, a reaction change or a delete keeps the message’s ' +
      'sequence, so `after` finds new messages only: a client that was away also reads again the pages it holds, and keeps each ' +
      'message’s newer copy by `revision`. `occurrenceId` keeps the messages tagged with that ' +
      'occurrence. Who may read is the event policy’s `chatReadAccess`, read live with the caller’s RSVP and ' +
      `event role: ${CHAT_ACCESS_LEVELS_DESCRIPTION} Only the event’s attendees take part: a server ` +
      'role, the Owner’s included, gives no way in (ADR 0009), and an API key has no chat of its own. Hosts, ' +
      'co-hosts and event moderators read the chat whatever `chatReadAccess` is, and while it is turned off.',
  })
  @ApiResponse({ status: Http.Ok, type: ChatHistoryDto, description: 'A page of the chat' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'Invalid query, or both `before` and `after` sent (code EVENT_CHAT_CURSOR_CONFLICT)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      `${USER_REQUIRED}; the chat is turned off (code EVENT_CHAT_OFF); or the caller may not read it (code ` +
      'EVENT_CHAT_READ_NOT_ALLOWED), because their RSVP or event role doesn’t let them, or because their own ' +
      'permissions don’t, as ones cached from before they joined don’t',
  })
  @ApiResponse({
    status: Http.NotFound,
    description: CHAT_NOT_FOUND,
  })
  @Get()
  getMessages(@Param('eventId') eventId: string, @Query() query: ListChatMessagesQueryDto) {
    return from(this.chatMessages.history(this.auditContext.getActor(), eventId, query)).pipe(
      map(({ messages, pagination }) => {
        assertListScopeComposed('messages', ResourceType.EventChatMessage);

        return { messages, pagination };
      }),
    );
  }

  @ApiOperation({
    summary: 'Send a chat message',
    description:
      'Sends a message as the caller, who must be an attendee who may read the chat and post in it. The text is ' +
      `Markdown, at most ${MAX_CHAT_MESSAGE_LENGTH} characters, and may mention at most ${MAX_CHAT_MENTIONS} users ` +
      'with `<@userId>`. A mention of a user who can’t read the chat is stored as plain text. `replyToId` names a ' +
      'message of the same chat, a deleted one included, and `occurrenceId` the date the message is sent from, ' +
      'which is its occurrence tag and never decides who reads it. `clientRequestId` makes a send safe to repeat: the same key from the same ' +
      'author in the same chat answers the message already sent, as it stands now, with the same 201. A ' +
      'repeat needs only to read the chat. A send is refused where the chat is read-only (a cancelled or ' +
      'archived event), under a host mute (the answer carries `mutedUntil`, `null` while it holds until ' +
      'it is lifted), or where the caller’s RSVP or event role may not post; hosts, co-hosts and event ' +
      'moderators are not held to a host mute or to the policy’s levels. Who may post is the event ' +
      `policy’s \`chatPostAccess\`: ${CHAT_ACCESS_LEVELS_DESCRIPTION} Spectators post only where the policy’s ` +
      '`chatSpectatorsMayPost` is set. Hosts, co-hosts and event moderators post whatever levels the policy ' +
      'sets and with the chat turned off, unless the event is cancelled or archived. A send marks as read the ' +
      'caller’s unread notifications of the chat messages before it, but for one of a mention edited into a message ' +
      'they had read; nothing is pushed, so refetch the unread count.',
  })
  @ApiResponse({ status: Http.Created, type: ChatMessageResponseDto, description: 'Message sent' })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      `Invalid body; ${TEXT_REFUSED}; a reply to a message that is not in this chat (code ` +
      'EVENT_CHAT_REPLY_NOT_FOUND); or an occurrence that is not one of the event’s (code ' +
      'EVENT_CHAT_OCCURRENCE_NOT_FOUND)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      `${USER_REQUIRED}; the caller may not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED); ` +
      'or may not post in it (codes EVENT_CHAT_READ_ONLY, EVENT_CHAT_POST_NOT_ALLOWED, EVENT_CHAT_MUTED with `mutedUntil`)',
  })
  @ApiResponse({
    status: Http.NotFound,
    description: CHAT_NOT_FOUND,
  })
  @Post()
  sendMessage(@Param('eventId') eventId: string, @Body() dto: SendChatMessageDto) {
    return from(this.chatMessages.send(this.auditContext.getActor(), eventId, dto)).pipe(
      map((chatMessage) => ({ message: t('success.event_chat.sent'), chatMessage })),
    );
  }

  @ApiOperation({
    summary: 'Edit a chat message',
    description:
      'Replaces the text of the caller’s own message, under the limits of a new one. Nobody else may edit it, ' +
      'a host, co-host or event moderator included, and it can be edited only while it stands: a deleted message ' +
      'answers 409. An edit needs what a send needs, so it is refused where the chat is read-only or the author is ' +
      'under a host mute, and it needs the event role’s grant to edit one’s own messages, or the answer is 403 `EVENT_CHAT_EDIT_NOT_ALLOWED`. A ' +
      'text equal to the one stored writes nothing and leaves the message unmarked as edited. A stored message ' +
      'keeps each mention as `<@id>` with no label, and a mention of someone who can’t read the chat is plain ' +
      'text, so a client that prefills an edit sends `<@id|Name>`, with the names from `mentions`.',
  })
  @ApiParam({ name: 'messageId', type: String })
  @ApiResponse({ status: Http.Ok, type: ChatMessageResponseDto, description: 'Message edited' })
  @ApiResponse({
    status: Http.BadRequest,
    description: `Invalid body; ${TEXT_REFUSED}`,
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      `${USER_REQUIRED}; the caller may not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED); ` +
      'the message is someone else’s (code EVENT_CHAT_NOT_AUTHOR); or the caller may not edit or post (codes ' +
      'EVENT_CHAT_EDIT_NOT_ALLOWED, EVENT_CHAT_READ_ONLY, EVENT_CHAT_POST_NOT_ALLOWED, EVENT_CHAT_MUTED with ' +
      '`mutedUntil`)',
  })
  @ApiResponse({
    status: Http.NotFound,
    description: CHAT_OR_MESSAGE_NOT_FOUND,
  })
  @ApiResponse({ status: Http.Conflict, description: 'The message is deleted (code EVENT_CHAT_MESSAGE_DELETED)' })
  @Patch(':messageId')
  editMessage(
    @Param('eventId') eventId: string,
    @Param('messageId') messageId: string,
    @Body() dto: EditChatMessageDto,
  ) {
    return from(this.chatMessages.edit(this.auditContext.getActor(), eventId, messageId, dto)).pipe(
      map((chatMessage) => ({ message: t('success.event_chat.edited'), chatMessage })),
    );
  }

  @ApiOperation({
    summary: 'Delete a chat message',
    description:
      'Deletes a message, leaving a placeholder in its place with no text and no reactions, which the answer ' +
      'carries. Its author ' +
      'may delete it where their event role holds the grant to delete one’s own messages, and a host, co-host or ' +
      'event moderator may delete anyone’s. Neither needs to post, so it works under a host mute and in a ' +
      'cancelled or archived event. A message already deleted answers its placeholder again, to someone who may ' +
      'delete it. A delete of someone else’s message is moderation, and is written to the audit log with no ' +
      'text. Unread notifications of the message are then removed; nothing is pushed, so a client refetches its ' +
      'unread count.',
  })
  @ApiParam({ name: 'messageId', type: String })
  @ApiResponse({ status: Http.Ok, type: ChatMessageResponseDto, description: 'Message deleted, as a placeholder' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      `${USER_REQUIRED}; the caller may not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED); ` +
      'or the message is not theirs to delete (code EVENT_CHAT_DELETE_NOT_ALLOWED)',
  })
  @ApiResponse({
    status: Http.NotFound,
    description: CHAT_OR_MESSAGE_NOT_FOUND,
  })
  @Delete(':messageId')
  deleteMessage(@Param('eventId') eventId: string, @Param('messageId') messageId: string) {
    return from(this.chatMessages.remove(this.auditContext.getActor(), eventId, messageId)).pipe(
      map((chatMessage) => ({ message: t('success.event_chat.deleted'), chatMessage })),
    );
  }
}
