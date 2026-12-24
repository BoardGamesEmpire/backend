import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { Controller, Delete, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { ChatMessageResponseDto } from '../dto/chat-message-response.dto';
import { ChatReactionService, MAX_DISTINCT_REACTIONS } from './chat-reaction.service';

/** The 403 every route answers an actor who takes part in no event chat. */
const USER_REQUIRED =
  'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED)';

/** The 403s both routes share: the actor's own, and the chat's read. */
const MAY_NOT_READ = `${USER_REQUIRED}; the caller may not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED)`;

/** The 404s of a route that names a message. */
const CHAT_OR_MESSAGE_NOT_FOUND =
  'No such event, or the caller is not an attendee of it, or was removed from it (code EVENT_CHAT_NOT_FOUND); or ' +
  'the message is not in this chat, or the caller may not read it (code EVENT_CHAT_MESSAGE_NOT_FOUND)';

/** The 400 of an emoji path. */
const NOT_AN_EMOJI =
  'Not a single emoji that this server knows (code EVENT_CHAT_REACTION_INVALID), or a path that is not valid ' +
  'percent-encoding (code REQUEST_PATH_UNREADABLE)';

/**
 * The reactions of the event chat's messages (#1548).
 *
 * No route carries `PoliciesGuard` or a policy, and none may: `chatAccess`
 * decides who takes part, inside the service, and a route-level check could
 * only refuse, with an uncoded 403, someone it would admit or refuse with its
 * own code (ADR 0009). `@ApiBearerAuth` alone is documented: an API key is no
 * user signed in as themself, and is refused.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@ApiParam({ name: 'eventId', type: String })
@ApiParam({ name: 'messageId', type: String })
@ApiParam({
  name: 'emoji',
  type: String,
  description: 'Percent-encoded, one emoji. It is stored in one form, so match on what the server returns.',
})
@Controller('events/:eventId/chat/messages/:messageId/reactions')
export class ChatReactionController {
  constructor(
    private readonly reactions: ChatReactionService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: 'React to a chat message',
    description:
      'Adds the caller’s reaction with this emoji, and answers the whole message. Doing it again changes nothing. A ' +
      `message holds at most ${MAX_DISTINCT_REACTIONS} different emoji, and anyone may still add one of those. A ` +
      'reaction needs what a send needs, so it is refused where the chat is read-only (a cancelled or archived ' +
      'event), under a host mute (the answer carries `mutedUntil`), or where the caller’s RSVP or event role may ' +
      'not post. A reaction the caller already has is answered all the same, so a repeat is safe to send. A change ' +
      'raises the message’s `revision`.',
  })
  @ApiResponse({ status: Http.Ok, type: ChatMessageResponseDto, description: 'Reaction added' })
  @ApiResponse({ status: Http.BadRequest, description: NOT_AN_EMOJI })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      `${MAY_NOT_READ}; or may not post in it (codes EVENT_CHAT_READ_ONLY, EVENT_CHAT_POST_NOT_ALLOWED, ` +
      'EVENT_CHAT_MUTED with `mutedUntil`)',
  })
  @ApiResponse({ status: Http.NotFound, description: CHAT_OR_MESSAGE_NOT_FOUND })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'The message is deleted (code EVENT_CHAT_MESSAGE_DELETED), or holds as many different emoji as it may (code ' +
      'EVENT_CHAT_TOO_MANY_REACTIONS, with `max`)',
  })
  @Put(':emoji')
  addReaction(@Param('eventId') eventId: string, @Param('messageId') messageId: string, @Param('emoji') emoji: string) {
    return from(this.reactions.add(this.auditContext.getActor(), eventId, messageId, emoji)).pipe(
      map((chatMessage) => ({ message: t('success.event_chat.reaction_added'), chatMessage })),
    );
  }

  @ApiOperation({
    summary: 'Remove a reaction from a chat message',
    description:
      'Removes the caller’s own reaction with this emoji, and answers the whole message. Removing one that is not ' +
      'there changes nothing, a deleted message included. It needs no right to post, so it works under a host mute ' +
      'and in a cancelled or archived event.',
  })
  @ApiResponse({ status: Http.Ok, type: ChatMessageResponseDto, description: 'Reaction removed' })
  @ApiResponse({ status: Http.BadRequest, description: NOT_AN_EMOJI })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: MAY_NOT_READ })
  @ApiResponse({ status: Http.NotFound, description: CHAT_OR_MESSAGE_NOT_FOUND })
  @Delete(':emoji')
  removeReaction(
    @Param('eventId') eventId: string,
    @Param('messageId') messageId: string,
    @Param('emoji') emoji: string,
  ) {
    return from(this.reactions.remove(this.auditContext.getActor(), eventId, messageId, emoji)).pipe(
      map((chatMessage) => ({ message: t('success.event_chat.reaction_removed'), chatMessage })),
    );
  }
}
